import type { KernelHandle, VsockConnection, VsockListener } from "unkernel/web";
import { execWithDeadline } from "../sandbox/vmExec";
import type { AgentSettings } from "../types";
import { resolveAnthropicCredential, resolveOpenAiBridgeCredential } from "./credentials";

export interface ProxyLogEntry {
  id: string;
  timestamp: number;
  target: "anthropic" | "openai" | "rejected";
  method: string;
  path: string;
  status: number | "error" | "aborted";
  durationMs: number;
  error?: string;
}

export const VSOCK_API_PROXY_PORT = 4100;
export const GUEST_API_PROXY_PORT = 4100;

const decoder = new TextDecoder();
const encoder = new TextEncoder();

export interface ParsedHttpRequest {
  method: string;
  targetPath: string;
  headers: Record<string, string>;
  body: Uint8Array;
}

export type BridgeRouteResult =
  | {
      ok: true;
      target: "anthropic" | "openai";
      url: string;
      upstreamPath: string;
      headers: Record<string, string>;
    }
  | {
      ok: false;
      target: "anthropic" | "openai" | "rejected";
      status: 401 | 403 | 404 | 405;
      code: string;
      message: string;
      allow?: string;
      upstreamPath: string;
    };

function concatBytes(chunks: Uint8Array[], maxBytes?: number): Uint8Array {
  if (chunks.length === 0) return new Uint8Array(0);
  if (chunks.length === 1 && (maxBytes === undefined || chunks[0].byteLength <= maxBytes)) {
    return chunks[0];
  }
  let total = 0;
  for (const c of chunks) total += c.byteLength;
  const limit = maxBytes !== undefined ? Math.min(total, maxBytes) : total;
  const out = new Uint8Array(limit);
  let off = 0;
  for (const c of chunks) {
    if (off >= limit) break;
    const take = Math.min(c.byteLength, limit - off);
    out.set(c.subarray(0, take), off);
    off += take;
  }
  return out;
}

function indexOfSubarray(haystack: Uint8Array, needle: Uint8Array, start = 0): number {
  outer: for (let i = start; i <= haystack.length - needle.length; i++) {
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
 * O(n) incremental HTTP/1.1 Transfer-Encoding: chunked decoder.
 * Processes each incoming buffer once without re-parsing prior chunks.
 */
export class IncrementalChunkDecoder {
  private state: "size" | "data" | "data_crlf" | "trailers" | "done" = "size";
  private remaining = 0;
  private ctrlBuf: Uint8Array = new Uint8Array(0);
  private decodedParts: Uint8Array[] = [];
  private result: Uint8Array | null = null;

  public feed(chunk: Uint8Array): Uint8Array | null {
    if (this.state === "done") return this.result;
    let pos = 0;

    while (pos < chunk.length) {
      if (this.state === "data") {
        const take = Math.min(this.remaining, chunk.length - pos);
        if (take > 0) {
          this.decodedParts.push(chunk.subarray(pos, pos + take));
          pos += take;
          this.remaining -= take;
        }
        if (this.remaining === 0) {
          this.state = "data_crlf";
        }
        continue;
      }

      if (this.state === "data_crlf") {
        // Expect trailing \r\n after chunk payload
        const need = 2 - this.ctrlBuf.length;
        const take = Math.min(need, chunk.length - pos);
        this.ctrlBuf = concatBytes([this.ctrlBuf, chunk.subarray(pos, pos + take)]);
        pos += take;
        if (this.ctrlBuf.length < 2) break;
        if (this.ctrlBuf[0] !== 13 || this.ctrlBuf[1] !== 10) {
          throw new Error("Malformed chunked encoding: missing CRLF after chunk payload");
        }
        this.ctrlBuf = new Uint8Array(0);
        this.state = "size";
        continue;
      }

      if (this.state === "size") {
        // Scan directly in `chunk` when ctrlBuf is empty for zero-copy fast path
        let lineBytes: Uint8Array | null = null;
        if (this.ctrlBuf.length === 0) {
          const nl = indexOfSubarray(chunk, CRLF, pos);
          if (nl !== -1) {
            lineBytes = chunk.subarray(pos, nl);
            pos = nl + 2;
          } else {
            this.ctrlBuf = chunk.subarray(pos);
            pos = chunk.length;
            break;
          }
        } else {
          const combined = concatBytes([this.ctrlBuf, chunk.subarray(pos)]);
          const nl = indexOfSubarray(combined, CRLF, 0);
          if (nl !== -1) {
            lineBytes = combined.subarray(0, nl);
            const consumedFromChunk = nl + 2 - this.ctrlBuf.length;
            this.ctrlBuf = new Uint8Array(0);
            pos += consumedFromChunk;
          } else {
            this.ctrlBuf = combined;
            pos = chunk.length;
            break;
          }
        }

        const sizeLine = decoder.decode(lineBytes).split(";")[0].trim();
        if (!/^[0-9a-fA-F]+$/.test(sizeLine)) {
          throw new Error(`Invalid chunk size: ${sizeLine}`);
        }
        const size = parseInt(sizeLine, 16);
        if (Number.isNaN(size) || size < 0) {
          throw new Error(`Invalid chunk size: ${sizeLine}`);
        }
        if (size === 0) {
          this.state = "trailers";
        } else {
          this.remaining = size;
          this.state = "data";
        }
        continue;
      }

      if (this.state === "trailers") {
        const combined =
          this.ctrlBuf.length === 0 ? chunk.subarray(pos) : concatBytes([this.ctrlBuf, chunk.subarray(pos)]);
        // Empty trailer block: starts immediately with \r\n
        if (combined.length >= 2 && combined[0] === 13 && combined[1] === 10) {
          this.ctrlBuf = new Uint8Array(0);
          this.state = "done";
          this.result = concatBytes(this.decodedParts);
          break;
        }
        // Non-empty trailer headers end with \r\n\r\n
        const end = indexOfSubarray(combined, CRLFCRLF, 0);
        if (end !== -1) {
          this.ctrlBuf = new Uint8Array(0);
          this.state = "done";
          this.result = concatBytes(this.decodedParts);
          break;
        }
        this.ctrlBuf = combined;
        pos = chunk.length;
      }
    }

    return this.state === "done" ? this.result : null;
  }

  public finishPartial(): Uint8Array {
    return this.result ?? concatBytes(this.decodedParts);
  }
}

/**
 * Decode HTTP/1.1 Transfer-Encoding: chunked body from buffered bytes.
 * Returns decoded body bytes once terminating `0\r\n\r\n` is seen, else null.
 */
export function tryDecodeChunked(buf: Uint8Array): Uint8Array | null {
  const dec = new IncrementalChunkDecoder();
  return dec.feed(buf);
}

export async function readHttpRequest(
  readable: ReadableStream<Uint8Array>
): Promise<ParsedHttpRequest | null> {
  const reader = readable.getReader();

  let headerChunks: Uint8Array[] = [];
  let headerParsed = false;
  let method = "";
  let targetPath = "";
  const headers: Record<string, string> = {};
  let contentLength: number | null = null;
  let isChunked = false;

  const bodyChunks: Uint8Array[] = [];
  let bodyLength = 0;
  const chunkDecoder = new IncrementalChunkDecoder();

  const ingestBodyChunk = (part: Uint8Array): Uint8Array | null => {
    if (isChunked) {
      return chunkDecoder.feed(part);
    }
    if (contentLength !== null) {
      if (part.byteLength > 0) {
        bodyChunks.push(part);
        bodyLength += part.byteLength;
      }
      if (bodyLength >= contentLength) {
        return concatBytes(bodyChunks, contentLength);
      }
      return null;
    }
    return new Uint8Array(0);
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        if (!headerParsed) return null;
        if (isChunked) {
          return { method, targetPath, headers, body: chunkDecoder.finishPartial() };
        }
        return {
          method,
          targetPath,
          headers,
          body: concatBytes(bodyChunks, contentLength ?? undefined),
        };
      }
      if (!value || value.byteLength === 0) continue;

      if (!headerParsed) {
        headerChunks.push(value);
        const headerBuf = concatBytes(headerChunks);
        const idx = indexOfSubarray(headerBuf, CRLFCRLF);
        if (idx === -1) continue;

        headerParsed = true;
        headerChunks = [];

        const headerText = decoder.decode(headerBuf.subarray(0, idx));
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
          const parsed = parseInt(headers["content-length"], 10);
          if (!Number.isNaN(parsed) && parsed >= 0) {
            contentLength = parsed;
          }
        }
        if ((headers["transfer-encoding"] || "").toLowerCase().includes("chunked")) {
          isChunked = true;
        }

        const initialBody = headerBuf.subarray(idx + 4);
        const completed = ingestBodyChunk(initialBody);
        if (completed !== null) {
          return { method, targetPath, headers, body: completed };
        }
      } else {
        const completed = ingestBodyChunk(value);
        if (completed !== null) {
          return { method, targetPath, headers, body: completed };
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
}

interface AllowedEndpoint {
  pattern: RegExp;
  methods: readonly string[];
}

const ANTHROPIC_ALLOWLIST: readonly AllowedEndpoint[] = [
  { pattern: /^\/v1\/messages$/, methods: ["POST"] },
  { pattern: /^\/v1\/messages\/count_tokens$/, methods: ["POST"] },
  { pattern: /^\/v1\/models$/, methods: ["GET"] },
  { pattern: /^\/v1\/models\/[A-Za-z0-9._:-]+$/, methods: ["GET"] },
];

const OPENAI_ALLOWLIST: readonly AllowedEndpoint[] = [
  { pattern: /^\/responses$/, methods: ["POST"] },
  { pattern: /^\/responses\/compact$/, methods: ["POST"] },
  { pattern: /^\/chat\/completions$/, methods: ["POST"] },
  { pattern: /^\/models$/, methods: ["GET"] },
  { pattern: /^\/models\/[A-Za-z0-9._:/-]+$/, methods: ["GET"] },
];

function splitPathAndQuery(rawPath: string): { pathname: string; query: string } | null {
  if (!rawPath || !rawPath.startsWith("/") || /[\r\n]/.test(rawPath)) {
    return null;
  }
  const qIdx = rawPath.indexOf("?");
  const pathname = qIdx === -1 ? rawPath : rawPath.slice(0, qIdx);
  const query = qIdx === -1 ? "" : rawPath.slice(qIdx);
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  // Reject path traversal, double slashes, backslashes, or authority injection (@)
  if (
    decoded.includes("..") ||
    decoded.includes("\\") ||
    decoded.includes("@") ||
    pathname.startsWith("//") ||
    decoded.startsWith("//")
  ) {
    return null;
  }
  return { pathname, query };
}

function matchAllowlist(
  method: string,
  pathname: string,
  allowlist: readonly AllowedEndpoint[]
): { allowed: true } | { allowed: false; status: 403 | 405; allow?: string } {
  const matched = allowlist.find((rule) => rule.pattern.test(pathname));
  if (!matched) {
    return { allowed: false, status: 403 };
  }
  if (!matched.methods.includes(method.toUpperCase())) {
    return { allowed: false, status: 405, allow: matched.methods.join(", ") };
  }
  return { allowed: true };
}

/**
 * Pure route, allowlist, and paired (apiKey, baseUrl) resolver for HostVsockApiBridge.
 */
export function resolveBridgeRoute(
  method: string,
  targetPath: string,
  settings: AgentSettings
): BridgeRouteResult {
  const upperMethod = method.toUpperCase();
  const parsed = splitPathAndQuery(targetPath);
  if (!parsed) {
    return {
      ok: false,
      target: "rejected",
      status: 403,
      code: "invalid_path",
      message: `Rejected invalid request path: ${targetPath}`,
      upstreamPath: targetPath,
    };
  }

  const { pathname, query } = parsed;

  // Match /anthropic or /anthropic/...
  if (pathname === "/anthropic" || pathname.startsWith("/anthropic/")) {
    const restPath = pathname.slice("/anthropic".length) || "/";
    const check = matchAllowlist(upperMethod, restPath, ANTHROPIC_ALLOWLIST);
    if (!check.allowed) {
      return {
        ok: false,
        target: "anthropic",
        status: check.status,
        code: check.status === 405 ? "method_not_allowed" : "path_not_allowed",
        message:
          check.status === 405
            ? `Method ${upperMethod} not allowed on ${restPath}`
            : `Endpoint ${restPath} is not permitted through the Anthropic host bridge`,
        allow: check.allow,
        upstreamPath: restPath,
      };
    }

    const cred = resolveAnthropicCredential(settings);
    if (!cred) {
      return {
        ok: false,
        target: "anthropic",
        status: 401,
        code: "missing_api_key",
        message: "No Anthropic API key configured in host Settings.",
        upstreamPath: restPath,
      };
    }

    return {
      ok: true,
      target: "anthropic",
      url: `${cred.baseUrl}${restPath}${query}`,
      upstreamPath: `${restPath}${query}`,
      headers: {
        "x-api-key": cred.apiKey,
        "anthropic-dangerous-direct-browser-access": "true",
      },
    };
  }

  // Match /openai or /openai/...
  if (pathname === "/openai" || pathname.startsWith("/openai/")) {
    const rawRest = pathname.slice("/openai".length) || "/";
    const normalizedPath =
      rawRest === "/v1" ? "/" : rawRest.startsWith("/v1/") ? rawRest.slice(3) : rawRest;

    const check = matchAllowlist(upperMethod, normalizedPath, OPENAI_ALLOWLIST);
    if (!check.allowed) {
      return {
        ok: false,
        target: "openai",
        status: check.status,
        code: check.status === 405 ? "method_not_allowed" : "path_not_allowed",
        message:
          check.status === 405
            ? `Method ${upperMethod} not allowed on ${normalizedPath}`
            : `Endpoint ${normalizedPath} is not permitted through the OpenAI host bridge`,
        allow: check.allow,
        upstreamPath: normalizedPath,
      };
    }

    const cred = resolveOpenAiBridgeCredential(settings);
    if (!cred) {
      return {
        ok: false,
        target: "openai",
        status: 401,
        code: "missing_api_key",
        message: "No OpenAI-compatible API key configured in host Settings.",
        upstreamPath: normalizedPath,
      };
    }

    return {
      ok: true,
      target: "openai",
      url: `${cred.baseUrl}${normalizedPath}${query}`,
      upstreamPath: `${normalizedPath}${query}`,
      headers: cred.apiKey ? { authorization: `Bearer ${cred.apiKey}` } : {},
    };
  }

  return {
    ok: false,
    target: "rejected",
    status: 404,
    code: "route_not_found",
    message: `Unknown bridge route: ${pathname}. Expected /anthropic/... or /openai/...`,
    upstreamPath: pathname,
  };
}

function statusTextFor(status: number): string {
  switch (status) {
    case 401:
      return "Unauthorized";
    case 403:
      return "Forbidden";
    case 404:
      return "Not Found";
    case 405:
      return "Method Not Allowed";
    case 502:
      return "Bad Gateway";
    default:
      return "Error";
  }
}

async function writeJsonErrorResponse(
  writer: WritableStreamDefaultWriter<Uint8Array>,
  status: number,
  type: string,
  message: string,
  extraHeaders?: Record<string, string>
): Promise<void> {
  const json = JSON.stringify({ error: { type, message } });
  const bodyBytes = encoder.encode(json);
  const lines = [
    `HTTP/1.1 ${status} ${statusTextFor(status)}`,
    "Content-Type: application/json",
    `Content-Length: ${bodyBytes.byteLength}`,
  ];
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      lines.push(`${k}: ${v}`);
    }
  }
  lines.push("Connection: close", "", "");
  await writer.write(encoder.encode(lines.join("\r\n"))).catch(() => {});
  await writer.write(bodyBytes).catch(() => {});
  await writer.close().catch(() => {});
}

/**
 * Host-side HTTP/1.1 API gateway over AF_VSOCK.
 *
 * Guest CLIs (`claude`, `codex`) run with dummy keys pointing at
 * http://127.0.0.1:4100/{anthropic,openai}. Every request crosses AF_VSOCK to
 * this host-side bridge, which enforces paired provider credentials and endpoint
 * allowlists, injects the real API key outside guest memory, and streams SSE
 * responses back byte-for-byte.
 */
export class HostVsockApiBridge {
  private listener: VsockListener | null = null;
  private running = false;
  private getSettings: () => AgentSettings;
  private logs: ProxyLogEntry[] = [];
  private listeners = new Set<(logs: ProxyLogEntry[]) => void>();
  private activeControllers = new Set<AbortController>();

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

    // Lightweight guest-side localhost TCP -> AF_VSOCK forwarder
    const startScript = [
      `if [ -f /tmp/kw-api-bridge.pid ]; then kill "$(cat /tmp/kw-api-bridge.pid)" 2>/dev/null || true; fi`,
      `printf '#!/bin/sh\\nexec /usr/bin/kwbox vsock connect ${VSOCK_API_PROXY_PORT}\\n' > /tmp/kw-api-bridge-conn.sh`,
      `chmod +x /tmp/kw-api-bridge-conn.sh`,
      `nohup /usr/bin/nc -lk -s 127.0.0.1 -p ${GUEST_API_PROXY_PORT} -e /tmp/kw-api-bridge-conn.sh </dev/null >/tmp/kw-api-bridge.log 2>&1 &`,
      `echo $! > /tmp/kw-api-bridge.pid`,
      `sleep 0.1`,
    ].join("\n");

    await execWithDeadline(vm, "/bin/sh", ["-c", startScript], { timeoutMs: 10000 });

    void this.acceptLoop(listener);
  }

  public stop(): void {
    this.running = false;
    for (const ac of this.activeControllers) {
      ac.abort();
    }
    this.activeControllers.clear();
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

  private async handleConnection(conn: VsockConnection): Promise<void> {
    const t0 = performance.now();
    const writer = conn.writable.getWriter();
    const upstreamAbort = new AbortController();
    this.activeControllers.add(upstreamAbort);

    let routeTarget: ProxyLogEntry["target"] = "rejected";
    let routeMethod = "PROXY";
    let routePath = "/vsock";

    // Abort upstream fetch if the vsock connection resets/closes or the writable side errors.
    // Using conn.closed + writer.closed (not conn.readable EOF) preserves HTTP clients that
    // half-close their write side while still waiting for the response.
    void conn.closed.then(
      () => upstreamAbort.abort(),
      () => upstreamAbort.abort()
    );
    void writer.closed.then(
      () => upstreamAbort.abort(),
      () => upstreamAbort.abort()
    );

    try {
      const req = await readHttpRequest(conn.readable);
      if (!req) {
        await writer.close().catch(() => {});
        return;
      }

      routeMethod = req.method;
      routePath = req.targetPath;

      const route = resolveBridgeRoute(req.method, req.targetPath, this.getSettings());
      routeTarget = route.target;
      routePath = route.upstreamPath;

      if (!route.ok) {
        this.pushLog({
          id: `px_${Date.now()}_${Math.random()}`,
          timestamp: Date.now(),
          target: route.target,
          method: req.method,
          path: route.upstreamPath,
          status: route.status,
          durationMs: Math.round(performance.now() - t0),
          error: route.message,
        });
        await writeJsonErrorResponse(
          writer,
          route.status,
          route.code,
          route.message,
          route.allow ? { Allow: route.allow } : undefined
        );
        return;
      }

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
        signal: upstreamAbort.signal,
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

      // Stream response back as HTTP/1.1 chunked encoding so SSE events arrive live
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
        try {
          while (!upstreamAbort.signal.aborted) {
            const { done, value } = await bodyReader.read();
            if (done) break;
            if (value && value.length > 0) {
              const prefix = encoder.encode(`${value.length.toString(16)}\r\n`);
              await writer.write(prefix);
              await writer.write(value);
              await writer.write(CRLF);
            }
          }
        } catch (streamErr) {
          upstreamAbort.abort();
          await bodyReader.cancel().catch(() => {});
          throw streamErr;
        } finally {
          bodyReader.releaseLock();
        }
      }

      if (!upstreamAbort.signal.aborted) {
        await writer.write(encoder.encode("0\r\n\r\n"));
        await writer.close();
      }
    } catch (err) {
      if (upstreamAbort.signal.aborted) {
        this.pushLog({
          id: `px_${Date.now()}_${Math.random()}`,
          timestamp: Date.now(),
          target: routeTarget,
          method: routeMethod,
          path: routePath,
          status: "aborted",
          durationMs: Math.round(performance.now() - t0),
          error: "Guest closed connection",
        });
        await writer.close().catch(() => {});
        return;
      }
      const msg = err instanceof Error ? err.message : String(err);
      this.pushLog({
        id: `px_${Date.now()}_${Math.random()}`,
        timestamp: Date.now(),
        target: routeTarget,
        method: routeMethod,
        path: routePath,
        status: "error",
        durationMs: Math.round(performance.now() - t0),
        error: msg,
      });
      await writeJsonErrorResponse(writer, 502, "proxy_error", msg);
    } finally {
      this.activeControllers.delete(upstreamAbort);
      conn.close();
    }
  }
}
