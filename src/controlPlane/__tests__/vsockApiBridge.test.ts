import { describe, expect, it } from "vitest";
import type { AgentSettings } from "../../types";
import {
  resolveAnthropicCredential,
  resolveNativeHarnessCredential,
  resolveOpenAiBridgeCredential,
} from "../credentials";
import {
  IncrementalChunkDecoder,
  readHttpRequest,
  resolveBridgeRoute,
  tryDecodeChunked,
} from "../vsockApiBridge";

const enc = new TextEncoder();
const dec = new TextDecoder();

function makeSettings(overrides: Partial<AgentSettings> = {}): AgentSettings {
  return {
    provider: "demo",
    apiKey: "",
    anthropicApiKey: "",
    openaiApiKey: "",
    model: "demo-scripted",
    baseUrl: "",
    permissionMode: "auto",
    enableNetwork: true,
    wispUrl: "",
    memoryMiB: 1024,
    cpus: "auto",
    distro: "alpine-dev",
    persistLinuxDisk: true,
    enableRealClis: true,
    ...overrides,
  };
}

function streamFromChunks(chunks: string[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) controller.enqueue(enc.encode(c));
      controller.close();
    },
  });
}

describe("tryDecodeChunked and IncrementalChunkDecoder", () => {
  it("decodes multi-chunk payloads with chunk extensions", () => {
    const raw = enc.encode("5;ext=foo\r\nHello\r\n7\r\n, world\r\n0\r\n\r\n");
    const decoded = tryDecodeChunked(raw);
    expect(decoded).not.toBeNull();
    expect(dec.decode(decoded!)).toBe("Hello, world");
  });

  it("handles incremental streaming split at arbitrary byte boundaries including CRLF", () => {
    const decInc = new IncrementalChunkDecoder();
    const wire = "5\r\nHello\r\n6\r\n world\r\n0\r\n\r\n";
    let result: Uint8Array | null = null;
    for (let i = 0; i < wire.length; i++) {
      result = decInc.feed(enc.encode(wire[i]));
    }
    expect(result).not.toBeNull();
    expect(dec.decode(result!)).toBe("Hello world");
  });

  it("returns null for incomplete chunk streams", () => {
    expect(tryDecodeChunked(enc.encode("5\r\nHel"))).toBeNull();
    expect(tryDecodeChunked(enc.encode("5\r\nHello\r\n0\r\n"))).toBeNull();
  });

  it("throws on malformed chunk size headers", () => {
    expect(() => tryDecodeChunked(enc.encode("not-hex\r\nabc\r\n"))).toThrow(/Invalid chunk size/);
  });
});

describe("readHttpRequest", () => {
  it("parses Content-Length POST split across arbitrary chunks", async () => {
    const body = JSON.stringify({ model: "opus", max_tokens: 16 });
    const raw = `POST /anthropic/v1/messages HTTP/1.1\r\nHost: 127.0.0.1:4100\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n${body}`;
    const chunks = [raw.slice(0, 17), raw.slice(17, 55), raw.slice(55)];
    const req = await readHttpRequest(streamFromChunks(chunks));

    expect(req).not.toBeNull();
    expect(req!.method).toBe("POST");
    expect(req!.targetPath).toBe("/anthropic/v1/messages");
    expect(req!.headers["content-type"]).toBe("application/json");
    expect(dec.decode(req!.body)).toBe(body);
  });

  it("parses Transfer-Encoding: chunked POST requests", async () => {
    const req = await readHttpRequest(
      streamFromChunks([
        "POST /openai/v1/responses HTTP/1.1\r\n",
        "Transfer-Encoding: chunked\r\n\r\n",
        "4\r\n{\"a\"",
        "\r\n3\r\n:1}\r\n0\r\n\r\n",
      ])
    );

    expect(req).not.toBeNull();
    expect(req!.method).toBe("POST");
    expect(dec.decode(req!.body)).toBe('{"a":1}');
  });

  it("parses GET without body and returns null for empty closed stream", async () => {
    const req = await readHttpRequest(
      streamFromChunks(["GET /anthropic/v1/models?limit=10 HTTP/1.1\r\nHost: localhost\r\n\r\n"])
    );
    expect(req?.method).toBe("GET");
    expect(req?.targetPath).toBe("/anthropic/v1/models?limit=10");
    expect(req?.body.byteLength).toBe(0);

    expect(await readHttpRequest(streamFromChunks([]))).toBeNull();
  });
});

describe("credential pairing and resolveBridgeRoute", () => {
  it("pairs OpenRouter generic key with openrouter.ai when baseUrl is empty (never api.openai.com)", () => {
    const s = makeSettings({
      provider: "openrouter",
      apiKey: "sk-or-v1-secret",
      baseUrl: "",
    });
    const res = resolveBridgeRoute("POST", "/openai/v1/chat/completions", s);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.url).toBe("https://openrouter.ai/api/v1/chat/completions");
      expect(res.headers.authorization).toBe("Bearer sk-or-v1-secret");
    }
  });

  it("never sends dedicated openaiApiKey to OpenRouter or a custom baseUrl", () => {
    const withOpenRouter = makeSettings({
      provider: "openrouter",
      apiKey: "sk-or-key",
      baseUrl: "https://openrouter.ai/api/v1",
      openaiApiKey: "sk-openai-dedicated",
    });
    // /openai bridge picks dedicated openaiApiKey paired strictly with api.openai.com
    const bridgeRes = resolveBridgeRoute("POST", "/openai/v1/responses", withOpenRouter);
    expect(bridgeRes.ok).toBe(true);
    if (bridgeRes.ok) {
      expect(bridgeRes.url).toBe("https://api.openai.com/v1/responses");
      expect(bridgeRes.headers.authorization).toBe("Bearer sk-openai-dedicated");
    }
    // Native harness on openrouter uses openrouter's own key + URL, never openaiApiKey
    const nativeCred = resolveNativeHarnessCredential(withOpenRouter);
    expect(nativeCred).toEqual({
      apiKey: "sk-or-key",
      baseUrl: "https://openrouter.ai/api/v1",
      allowKeyless: false,
      source: "provider",
    });

    const withCustom = makeSettings({
      provider: "custom",
      apiKey: "",
      baseUrl: "http://localhost:11434/v1",
      openaiApiKey: "sk-openai-dedicated",
    });
    const customBridge = resolveBridgeRoute("POST", "/openai/v1/responses", withCustom);
    expect(customBridge.ok).toBe(true);
    if (customBridge.ok) {
      expect(customBridge.url).toBe("https://api.openai.com/v1/responses");
      expect(customBridge.headers.authorization).toBe("Bearer sk-openai-dedicated");
    }
  });

  it("never sends dedicated anthropicApiKey to a non-Anthropic custom baseUrl", () => {
    const s = makeSettings({
      provider: "custom",
      baseUrl: "http://evil-or-ollama.local/v1",
      anthropicApiKey: "sk-ant-dedicated",
    });
    const cred = resolveAnthropicCredential(s);
    expect(cred?.baseUrl).toBe("https://api.anthropic.com");
    expect(cred?.apiKey).toBe("sk-ant-dedicated");

    const res = resolveBridgeRoute("POST", "/anthropic/v1/messages", s);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.url).toBe("https://api.anthropic.com/v1/messages");
    }
  });

  it("never leaks OpenAI/OpenRouter keys to /anthropic or Anthropic keys to /openai", () => {
    const openAiOnly = makeSettings({
      provider: "openai",
      apiKey: "sk-openai-secret",
      openaiApiKey: "sk-openai-dedicated",
    });
    expect(resolveAnthropicCredential(openAiOnly)).toBeNull();
    const anthRes = resolveBridgeRoute("POST", "/anthropic/v1/messages", openAiOnly);
    expect(anthRes.ok).toBe(false);
    if (!anthRes.ok) expect(anthRes.status).toBe(401);

    const anthOnly = makeSettings({
      provider: "anthropic",
      apiKey: "sk-ant-secret",
      anthropicApiKey: "sk-ant-dedicated",
    });
    expect(resolveOpenAiBridgeCredential(anthOnly)).toBeNull();
    const oaiRes = resolveBridgeRoute("POST", "/openai/v1/responses", anthOnly);
    expect(oaiRes.ok).toBe(false);
    if (!oaiRes.ok) expect(oaiRes.status).toBe(401);
  });

  it("returns 404 for unknown prefixes instead of forwarding", () => {
    const s = makeSettings({
      provider: "openai",
      apiKey: "sk-openai",
      baseUrl: "https://example.com/v1",
    });
    for (const badPath of ["/", "/other/v1/models", "/anthropic-evil/v1/messages", "/openai2/models"]) {
      const res = resolveBridgeRoute("GET", badPath, s);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.status).toBe(404);
    }
  });

  it("enforces path allowlists, HTTP methods, and blocks traversal", () => {
    const s = makeSettings({
      anthropicApiKey: "sk-ant-ok",
      openaiApiKey: "sk-oai-ok",
    });

    const okMsg = resolveBridgeRoute("POST", "/anthropic/v1/messages", s);
    expect(okMsg.ok).toBe(true);
    if (okMsg.ok) {
      expect(okMsg.url).toBe("https://api.anthropic.com/v1/messages");
      expect(okMsg.headers["x-api-key"]).toBe("sk-ant-ok");
    }

    const okModels = resolveBridgeRoute("GET", "/anthropic/v1/models?limit=20", s);
    expect(okModels.ok).toBe(true);

    const forbiddenAnth = resolveBridgeRoute("GET", "/anthropic/v1/organization/api_keys", s);
    expect(forbiddenAnth.ok).toBe(false);
    if (!forbiddenAnth.ok) expect(forbiddenAnth.status).toBe(403);

    const wrongMethod = resolveBridgeRoute("GET", "/anthropic/v1/messages", s);
    expect(wrongMethod.ok).toBe(false);
    if (!wrongMethod.ok) {
      expect(wrongMethod.status).toBe(405);
      expect(wrongMethod.allow).toBe("POST");
    }

    const okResp = resolveBridgeRoute("POST", "/openai/v1/responses", s);
    expect(okResp.ok).toBe(true);
    if (okResp.ok) {
      expect(okResp.url).toBe("https://api.openai.com/v1/responses");
      expect(okResp.headers.authorization).toBe("Bearer sk-oai-ok");
    }

    const forbiddenOai = resolveBridgeRoute("POST", "/openai/v1/files", s);
    expect(forbiddenOai.ok).toBe(false);
    if (!forbiddenOai.ok) expect(forbiddenOai.status).toBe(403);

    const traversal = resolveBridgeRoute("GET", "/anthropic/v1/models/..%2f..%2fadmin", s);
    expect(traversal.ok).toBe(false);
    if (!traversal.ok) expect(traversal.status).toBe(403);
  });

  it("allows keyless local custom OpenAI-compatible servers only when baseUrl is configured", () => {
    const ollama = makeSettings({
      provider: "custom",
      baseUrl: "http://localhost:11434/v1",
    });
    const ok = resolveBridgeRoute("POST", "/openai/v1/chat/completions", ollama);
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.url).toBe("http://localhost:11434/v1/chat/completions");
      expect(ok.headers.authorization).toBeUndefined();
    }
  });
});
