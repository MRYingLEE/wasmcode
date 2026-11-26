import type { KernelHandle, VsockConnection, VsockListener } from "unkernel/web";
import type { AgentSettings } from "../types";

export interface ProxyLogEntry {
  id: string;
  timestamp: number;
  target: "anthropic" | "openai" | "custom";
  method: string;
  path: string;
  status: number | "error";
  durationMs: number;
  error?: string;
}

export const VSOCK_API_PROXY_PORT = 4100;
export const GUEST_API_PROXY_PORT = 4100;

const decoder = new TextDecoder();
const encoder = new TextEncoder();

interface ParsedHttpRequest {
  method: string;
  targetPath: string;
  headers: Record<string, string>;
  body: Uint8Array;
}

function concatBytes(chunks: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const c of chunks) total += c.byteLength;
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

function indexOfSubarray(haystack: Uint8Array, needle: Uint8Array): number {
  outer: for (let i = 0; i <= haystack.length - needle.length; i++) {
    for (let j = 0; j < needle.length; j++) {
      if (haystack[i + j] !== needle[j]) continue outer;
    }
    return i;
  }
  return -1;
}

const CRLFCRLF = new Uint8Array([13, 10, 13, 10]);
const CRLF = new Uint8Array([13, 10]);

/**
 * Decode HTTP/1.1 Transfer-Encoding: chunked body from buffered bytes.
 * Returns decoded body bytes once terminating `0\r\n\r\n` is seen, else null.
 */
function tryDecodeChunked(buf: Uint8Array): Uint8Array | null {
  const parts: Uint8Array[] = [];
  let pos = 0;
  while (true) {
    const lineEnd = indexOfSubarray(buf.subarray(pos), CRLF);
    if (lineEnd === -1) return null;
    const sizeLine = decoder.decode(buf.subarray(pos, pos + lineEnd)).split(";")[0].trim();
    const size = parseInt(sizeLine, 16);
    if (Number.isNaN(size)) throw new Error(`Invalid chunk size: ${sizeLine}`);
    pos += lineEnd + 2;
    if (size === 0) {
      // Wait for trailing CRLF after 0-chunk
      if (buf.length < pos + 2) return null;
      return concatBytes(parts);
    }
    if (buf.length < pos + size + 2) return null;
    parts.push(buf.subarray(pos, pos + size));
    pos += size + 2;
  }
}

async function readHttpRequest(readable: ReadableStream<Uint8Array>): Promise<ParsedHttpRequest | null> {
  const reader = readable.getReader();
  let buf: Uint8Array = new Uint8Array(0);

  let headerEnd = -1;
  let method = "";
  let targetPath = "";
  const headers: Record<string, string> = {};
  let contentLength: number | null = null;
  let isChunked = false;

  try {
    while (true) {
      if (headerEnd === -1) {
        const idx = indexOfSubarray(buf, CRLFCRLF);
        if (idx !== -1) {
          headerEnd = idx + 4;
          const headerText = decoder.decode(buf.subarray(0, idx));
          const lines = headerText.split("\r\n");
          const reqLine = lines[0] || "";
          const [m, p] = reqLine.split(" ");
          method = (m || "GET").toUpperCase();
          targetPath = p || "/";
          for (let i = 1; i < lines.length; i++) {
            const colon = lines[i].indexOf(":");
            if (colon === -1) continue;
            const k = lines[i].slice(0, colon).trim().toLowerCase();
            const v = lines[i].slice(colon + 1).trim();
            headers[k] = v;
          }
          if (headers["content-length"] !== undefined) {
            contentLength = parseInt(headers["content-length"], 10);
          }
          if ((headers["transfer-encoding"] || "").toLowerCase().includes("chunked")) {
            isChunked = true;
          }
        }
      }

      if (headerEnd !== -1) {
        const bodyBuf = buf.subarray(headerEnd);
        if (isChunked) {
          const decoded = tryDecodeChunked(bodyBuf);
          if (decoded !== null) {
            return { method, targetPath, headers, body: decoded };
          }
        } else if (contentLength !== null) {
          if (bodyBuf.length >= contentLength) {
            return { method, targetPath, headers, body: bodyBuf.subarray(0, contentLength) };
          }
        } else {
          // No body expected for GET/HEAD/DELETE without Content-Length
          return { method, targetPath, headers, body: new Uint8Array(0) };
        }
      }

      const { done, value } = await reader.read();
      if (done) {
        if (headerEnd === -1) return null;
        return { method, targetPath, headers, body: buf.subarray(headerEnd) };
      }
      if (value && value.length > 0) {
        buf = concatBytes([buf, value]);
      }
    }
  } finally {
    reader.releaseLock();
  }
}

/**
 * Host-side HTTP/1.1 API gateway over AF_VSOCK.
 *
 * Guest CLIs (`claude`, `codex`) run completely air-gapped with dummy keys and
 * point ANTHROPIC_BASE_URL / OPENAI_BASE_URL at http://127.0.0.1:4100/{anthropic,openai}.
 * Every request crosses AF_VSOCK to this host-side bridge, which injects the REAL
 * API key from host browser memory and streams the response back byte-for-byte.
 */
export class HostVsockApiBridge {
  private listener: VsockListener | null = null;
  private running = false;
  private getSettings: () => AgentSettings;
  private logs: ProxyLogEntry[] = [];
  private listeners = new Set<(logs: ProxyLogEntry[]) => void>();

  constructor(getSettings: () => AgentSettings) {
    this.getSettings = getSettings;
  }

  public getLogs(): ProxyLogEntry[] {
    return this.logs;
  }

  public onLogs(fn: (logs: ProxyLogEntry[]) => void): () => void {
    this.listeners.add(fn);
    fn(this.logs);
    return () => this.listeners.delete(fn);
  }

  private pushLog(entry: ProxyLogEntry) {
    this.logs = [entry, ...this.logs].slice(0, 80);
    for (const fn of this.listeners) fn(this.logs);
  }

  public async start(vm: KernelHandle): Promise<void> {
    this.stop();
    if (!vm.vsock) {
      throw new Error("VM has no AF_VSOCK device enabled.");
    }
    const listener = vm.vsock.listen(VSOCK_API_PROXY_PORT);
    this.listener = listener;
    this.running = true;

    // Start the lightweight guest-side localhost TCP -> AF_VSOCK forwarder
    // Uses BusyBox nc + kwbox (zero Node overhead, works on both alpine-dev and alpine-minimal)
    const startScript = [
      `if [ -f /tmp/kw-api-bridge.pid ]; then kill "$(cat /tmp/kw-api-bridge.pid)" 2>/dev/null || true; fi`,
      `printf '#!/bin/sh\\nexec /usr/bin/kwbox vsock connect ${VSOCK_API_PROXY_PORT}\\n' > /tmp/kw-api-bridge-conn.sh`,
      `chmod +x /tmp/kw-api-bridge-conn.sh`,
      `nohup /usr/bin/nc -lk -s 127.0.0.1 -p ${GUEST_API_PROXY_PORT} -e /tmp/kw-api-bridge-conn.sh </dev/null >/tmp/kw-api-bridge.log 2>&1 &`,
      `echo $! > /tmp/kw-api-bridge.pid`,
      `sleep 0.1`,
    ].join("\n");

    await vm.exec("/bin/sh", ["-c", startScript], { timeout: 10000 });

    void this.acceptLoop(listener);
  }

  public stop(): void {
    this.running = false;
    if (this.listener) {
      try {
        this.listener.close();
      } catch {
        // ignore close errors
      }
      this.listener = null;
    }
  }

  private async acceptLoop(listener: VsockListener): Promise<void> {
    while (this.running && this.listener === listener) {
      try {
        const conn = await listener.accept();
        if (!conn) break;
        void this.handleConnection(conn);
      } catch {
        break;
      }
    }
  }

  private resolveUpstream(targetPath: string): {
    target: "anthropic" | "openai" | "custom";
    url: string;
    upstreamPath: string;
    headers: Record<string, string>;
  } {
    const settings = this.getSettings();

    if (targetPath.startsWith("/anthropic")) {
      const rest = targetPath.slice("/anthropic".length) || "/";
      const base =
        settings.provider === "anthropic" && settings.baseUrl
          ? settings.baseUrl.replace(/\/+$/, "")
          : "https://api.anthropic.com";
      const key = settings.anthropicApiKey?.trim() || settings.apiKey.trim();
      return {
        target: "anthropic",
        url: `${base}${rest.startsWith("/") ? rest : "/" + rest}`,
        upstreamPath: rest,
        headers: {
          "x-api-key": key,
          "anthropic-dangerous-direct-browser-access": "true",
        },
      };
    }

    if (targetPath.startsWith("/openai")) {
      const rest = targetPath.slice("/openai".length) || "/";
      const base =
        (settings.provider === "openai" || settings.provider === "openrouter" || settings.provider === "custom") &&
        settings.baseUrl
          ? settings.baseUrl.replace(/\/+$/, "")
          : "https://api.openai.com/v1";
      // Avoid duplicating /v1 if guest sends /openai/v1/responses and base already ends in /v1
      const normalizedRest =
        base.endsWith("/v1") && rest.startsWith("/v1/") ? rest.slice(3) : rest;
      const key = settings.openaiApiKey?.trim() || settings.apiKey.trim();
      return {
        target: "openai",
        url: `${base}${normalizedRest.startsWith("/") ? normalizedRest : "/" + normalizedRest}`,
        upstreamPath: normalizedRest,
        headers: key ? { authorization: `Bearer ${key}` } : {},
      };
    }

    const base = (settings.baseUrl || "https://api.openai.com/v1").replace(/\/+$/, "");
    const key = settings.apiKey.trim();
    return {
      target: "custom",
      url: `${base}${targetPath.startsWith("/") ? targetPath : "/" + targetPath}`,
      upstreamPath: targetPath,
      headers: key ? { authorization: `Bearer ${key}` } : {},
    };
  }

  private async handleConnection(conn: VsockConnection): Promise<void> {
    const t0 = performance.now();
    const writer = conn.writable.getWriter();

    try {
      const req = await readHttpRequest(conn.readable);
      if (!req) {
        await writer.close().catch(() => {});
        return;
      }

      const route = this.resolveUpstream(req.targetPath);

      // Copy safe headers from guest CLI, stripping hop-by-hop and guest dummy auth headers
      const forwardHeaders = new Headers();
      const skip = new Set([
        "host",
        "connection",
        "content-length",
        "transfer-encoding",
        "accept-encoding",
        "x-api-key",
        "authorization",
      ]);
      for (const [k, v] of Object.entries(req.headers)) {
        if (!skip.has(k)) {
          forwardHeaders.set(k, v);
        }
      }
      for (const [k, v] of Object.entries(route.headers)) {
        if (v) forwardHeaders.set(k, v);
      }

      const fetchBody =
        req.method === "GET" || req.method === "HEAD" || req.body.length === 0
          ? undefined
          : new Blob([new Uint8Array(req.body)]);

      const resp = await fetch(route.url, {
        method: req.method,
        headers: forwardHeaders,
        body: fetchBody,
      });

      this.pushLog({
        id: `px_${Date.now()}_${Math.random()}`,
        timestamp: Date.now(),
        target: route.target,
        method: req.method,
        path: route.upstreamPath,
        status: resp.status,
        durationMs: Math.round(performance.now() - t0),
      });

      // Stream response back as HTTP/1.1 chunked encoding so SSE events arrive live!
      const respLines: string[] = [`HTTP/1.1 ${resp.status} ${resp.statusText || "OK"}`];
      resp.headers.forEach((val, key) => {
        const lower = key.toLowerCase();
        if (
          lower === "content-length" ||
          lower === "transfer-encoding" ||
          lower === "content-encoding" ||
          lower === "connection"
        ) {
          return;
        }
        respLines.push(`${key}: ${val}`);
      });
      respLines.push("Transfer-Encoding: chunked");
      respLines.push("Connection: close");
      respLines.push("", "");

      await writer.write(encoder.encode(respLines.join("\r\n")));

      if (resp.body) {
        const bodyReader = resp.body.getReader();
        while (true) {
          const { done, value } = await bodyReader.read();
          if (done) break;
          if (value && value.length > 0) {
            const prefix = encoder.encode(`${value.length.toString(16)}\r\n`);
            await writer.write(prefix);
            await writer.write(value);
            await writer.write(CRLF);
          }
        }
      }

      await writer.write(encoder.encode("0\r\n\r\n"));
      await writer.close();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.pushLog({
        id: `px_${Date.now()}_${Math.random()}`,
        timestamp: Date.now(),
        target: "custom",
        method: "PROXY",
        path: "/vsock",
        status: "error",
        durationMs: Math.round(performance.now() - t0),
        error: msg,
      });
      const errJson = JSON.stringify({ error: { type: "proxy_error", message: msg } });
      const errResp = [
        "HTTP/1.1 502 Bad Gateway",
        "Content-Type: application/json",
        `Content-Length: ${encoder.encode(errJson).length}`,
        "Connection: close",
        "",
        errJson,
      ].join("\r\n");
      await writer.write(encoder.encode(errResp)).catch(() => {});
      await writer.close().catch(() => {});
    } finally {
      conn.close();
    }
  }
}
