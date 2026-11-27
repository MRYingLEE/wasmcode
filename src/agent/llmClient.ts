import { resolveNativeHarnessCredential } from "../controlPlane/credentials";
import type { AgentSettings } from "../types";
import { AGENT_TOOLS } from "./tools";

export interface LlmToolCall {
  id: string;
  name: string;
  input: Record<string, unknown>;
}

export type LlmConversationMessage =
  | { role: "user"; content: string }
  | { role: "assistant"; text: string; toolCalls: LlmToolCall[] }
  | {
      role: "tool_results";
      results: Array<{ toolUseId: string; name: string; content: string; isError: boolean }>;
    };

export interface LlmTurnResult {
  text: string;
  toolCalls: LlmToolCall[];
}

export async function callLlmStream(opts: {
  settings: AgentSettings;
  systemPrompt: string;
  messages: LlmConversationMessage[];
  onTextDelta: (delta: string) => void;
  signal: AbortSignal;
}): Promise<LlmTurnResult> {
  const { settings } = opts;

  if (settings.provider === "demo") {
    return runDemoTurn(opts.messages, settings, opts.onTextDelta);
  }
  const cred = resolveNativeHarnessCredential(settings);
  if (!cred) {
    throw new Error(
      `No API key configured for ${settings.provider}. Open Settings to add a key, or switch Provider to "Built-in Demo (No Key)".`
    );
  }
  const resolvedOpts = {
    ...opts,
    settings: {
      ...settings,
      apiKey: cred.apiKey,
      baseUrl: cred.baseUrl,
    },
  };
  if (settings.provider === "anthropic") {
    return callAnthropicStream(resolvedOpts);
  }
  return callOpenAiCompatStream(resolvedOpts);
}

// ---- Anthropic Messages API (Direct Browser Access + SSE Streaming) ----

async function callAnthropicStream(opts: {
  settings: AgentSettings;
  systemPrompt: string;
  messages: LlmConversationMessage[];
  onTextDelta: (delta: string) => void;
  signal: AbortSignal;
}): Promise<LlmTurnResult> {
  const { settings, systemPrompt, messages, onTextDelta, signal } = opts;
  const endpoint = settings.baseUrl.replace(/\/+$/, "") + "/v1/messages";

  const apiMessages = messages.map((m) => {
    if (m.role === "user") {
      return { role: "user", content: m.content };
    }
    if (m.role === "assistant") {
      const blocks: Array<Record<string, unknown>> = [];
      if (m.text) blocks.push({ type: "text", text: m.text });
      for (const tc of m.toolCalls) {
        blocks.push({ type: "tool_use", id: tc.id, name: tc.name, input: tc.input });
      }
      return { role: "assistant", content: blocks };
    }
    return {
      role: "user",
      content: m.results.map((r) => ({
        type: "tool_result",
        tool_use_id: r.toolUseId,
        content: r.content,
        is_error: r.isError,
      })),
    };
  });

  const resp = await fetch(endpoint, {
    method: "POST",
    signal,
    headers: {
      "content-type": "application/json",
      "x-api-key": settings.apiKey.trim(),
      "anthropic-version": "2023-06-01",
      "anthropic-dangerous-direct-browser-access": "true",
    },
    body: JSON.stringify({
      model: settings.model || "claude-sonnet-4-5-20250929",
      max_tokens: 4096,
      stream: true,
      system: systemPrompt,
      tools: AGENT_TOOLS,
      messages: apiMessages,
    }),
  });

  if (!resp.ok || !resp.body) {
    const errBody = await resp.text().catch(() => "");
    throw new Error(`Anthropic API error (${resp.status}): ${errBody.slice(0, 400)}`);
  }

  let fullText = "";
  const toolBlocks = new Map<number, { id: string; name: string; jsonBuf: string }>();

  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });

    let idx: number;
    while ((idx = buf.indexOf("\n\n")) !== -1) {
      const rawEvent = buf.slice(0, idx);
      buf = buf.slice(idx + 2);

      const dataLines = rawEvent
        .split("\n")
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).trim());
      if (dataLines.length === 0) continue;

      const payload = dataLines.join("\n");
      if (payload === "[DONE]") continue;

      let evt: Record<string, unknown>;
      try {
        evt = JSON.parse(payload);
      } catch {
        continue;
      }

      if (evt.type === "content_block_start") {
        const index = Number(evt.index);
        const block = evt.content_block as Record<string, unknown> | undefined;
        if (block?.type === "tool_use") {
          toolBlocks.set(index, {
            id: String(block.id),
            name: String(block.name),
            jsonBuf: "",
          });
        }
      } else if (evt.type === "content_block_delta") {
        const index = Number(evt.index);
        const delta = evt.delta as Record<string, unknown> | undefined;
        if (delta?.type === "text_delta" && typeof delta.text === "string") {
          fullText += delta.text;
          onTextDelta(delta.text);
        } else if (delta?.type === "input_json_delta" && typeof delta.partial_json === "string") {
          const tb = toolBlocks.get(index);
          if (tb) tb.jsonBuf += delta.partial_json;
        }
      } else if (evt.type === "error") {
        const err = evt.error as { message?: string } | undefined;
        throw new Error(err?.message || "Anthropic stream error");
      }
    }
  }

  const toolCalls: LlmToolCall[] = [];
  for (const [, tb] of Array.from(toolBlocks.entries()).sort((a, b) => a[0] - b[0])) {
    let parsed: Record<string, unknown> = {};
    try {
      parsed = tb.jsonBuf ? JSON.parse(tb.jsonBuf) : {};
    } catch {
      parsed = {};
    }
    toolCalls.push({ id: tb.id, name: tb.name, input: parsed });
  }

  return { text: fullText, toolCalls };
}

// ---- OpenAI / OpenRouter / Custom OpenAI-Compatible API ----

async function callOpenAiCompatStream(opts: {
  settings: AgentSettings;
  systemPrompt: string;
  messages: LlmConversationMessage[];
  onTextDelta: (delta: string) => void;
  signal: AbortSignal;
}): Promise<LlmTurnResult> {
  const { settings, systemPrompt, messages, onTextDelta, signal } = opts;

  const endpoint = settings.baseUrl.replace(/\/+$/, "") + "/chat/completions";

  const apiMessages: Array<Record<string, unknown>> = [{ role: "system", content: systemPrompt }];
  for (const m of messages) {
    if (m.role === "user") {
      apiMessages.push({ role: "user", content: m.content });
    } else if (m.role === "assistant") {
      const msg: Record<string, unknown> = {
        role: "assistant",
        content: m.text || null,
      };
      if (m.toolCalls.length > 0) {
        msg.tool_calls = m.toolCalls.map((tc) => ({
          id: tc.id,
          type: "function",
          function: {
            name: tc.name,
            arguments: JSON.stringify(tc.input),
          },
        }));
      }
      apiMessages.push(msg);
    } else {
      for (const r of m.results) {
        apiMessages.push({
          role: "tool",
          tool_call_id: r.toolUseId,
          content: r.content,
        });
      }
    }
  }

  const tools = AGENT_TOOLS.map((t) => ({
    type: "function",
    function: {
      name: t.name,
      description: t.description,
      parameters: t.input_schema,
    },
  }));

  const headers: Record<string, string> = {
    "content-type": "application/json",
  };
  if (settings.apiKey.trim()) {
    headers["authorization"] = `Bearer ${settings.apiKey.trim()}`;
  }

  const resp = await fetch(endpoint, {
    method: "POST",
    signal,
    headers,
    body: JSON.stringify({
      model:
        settings.model ||
        (settings.provider === "openrouter" ? "anthropic/claude-sonnet-4.5" : "gpt-4.1"),
      stream: true,
      messages: apiMessages,
      tools,
    }),
  });

  if (!resp.ok || !resp.body) {
    const errBody = await resp.text().catch(() => "");
    throw new Error(`API error (${resp.status}): ${errBody.slice(0, 400)}`);
  }

  let fullText = "";
  const tcMap = new Map<number, { id: string; name: string; argsBuf: string }>();

  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });

    let idx: number;
    while ((idx = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line.startsWith("data:")) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === "[DONE]") continue;

      let chunk: Record<string, unknown>;
      try {
        chunk = JSON.parse(payload);
      } catch {
        continue;
      }

      const choices = chunk.choices as Array<{ delta?: Record<string, unknown> }> | undefined;
      const delta = choices?.[0]?.delta;
      if (!delta) continue;

      if (typeof delta.content === "string" && delta.content.length > 0) {
        fullText += delta.content;
        onTextDelta(delta.content);
      }

      const toolCallsDelta = delta.tool_calls as
        | Array<{
            index?: number;
            id?: string;
            function?: { name?: string; arguments?: string };
          }>
        | undefined;
      if (toolCallsDelta) {
        for (const tcd of toolCallsDelta) {
          const i = tcd.index ?? 0;
          const existing = tcMap.get(i) ?? { id: `call_${i}_${Date.now()}`, name: "", argsBuf: "" };
          if (tcd.id) existing.id = tcd.id;
          if (tcd.function?.name) existing.name += tcd.function.name;
          if (tcd.function?.arguments) existing.argsBuf += tcd.function.arguments;
          tcMap.set(i, existing);
        }
      }
    }
  }

  const toolCalls: LlmToolCall[] = [];
  for (const [, tc] of Array.from(tcMap.entries()).sort((a, b) => a[0] - b[0])) {
    let parsed: Record<string, unknown> = {};
    try {
      parsed = tc.argsBuf ? JSON.parse(tc.argsBuf) : {};
    } catch {
      parsed = {};
    }
    toolCalls.push({ id: tc.id, name: tc.name, input: parsed });
  }

  return { text: fullText, toolCalls };
}

// ---- Built-in Demo Mode (executes REAL tools inside the Wasm Linux kernel, no API key needed) ----

async function streamFakeText(text: string, onTextDelta: (d: string) => void): Promise<string> {
  const words = text.split(/(\s+)/);
  for (const w of words) {
    onTextDelta(w);
    await new Promise((r) => setTimeout(r, 12));
  }
  return text;
}

async function runDemoTurn(
  messages: LlmConversationMessage[],
  settings: AgentSettings,
  onTextDelta: (delta: string) => void
): Promise<LlmTurnResult> {
  let lastUserIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === "user") {
      lastUserIdx = i;
      break;
    }
  }
  const userText = (messages[lastUserIdx] as { role: "user"; content: string }).content.toLowerCase();
  const roundsSinceUser = messages
    .slice(lastUserIdx + 1)
    .filter((m) => m.role === "tool_results").length;

  // Scenario 1: Kernel & Pre-baked Toolchain inspection
  if (
    userText.includes("kernel") ||
    userText.includes("uname") ||
    userText.includes("toolchain") ||
    userText.includes("python") && userText.includes("node") ||
    userText.includes("inspect")
  ) {
    if (roundsSinceUser === 0) {
      const t = await streamFakeText(
        "Let me inspect the live WebAssembly Linux kernel and pre-baked air-gapped developer toolchain using `Bash`.",
        onTextDelta
      );
      const cmd =
        settings.distro === "alpine-dev"
          ? "uname -a && echo '--- Toolchain (air-gapped) ---' && python3 --version && echo \"node $(node -v) / npm $(npm -v)\" && git --version && rg --version | head -n 1 && jq --version && sqlite3 --version && echo '--- Real Agent CLIs (/opt/agents) ---' && (/opt/agents/bin/claude --version 2>/dev/null || echo 'claude: not mounted') && (/opt/agents/bin/codex --version 2>/dev/null || echo 'codex: not mounted') && echo '--- Memory & Disk ---' && free -m && df -h /workspace"
          : "uname -a && cat /etc/alpine-release && free -m && df -h /workspace";
      return {
        text: t,
        toolCalls: [
          {
            id: `demo_${Date.now()}_1`,
            name: "Bash",
            input: {
              description: "Inspect Linux kernel & pre-baked toolchain versions",
              command: cmd,
            },
          },
        ],
      };
    }
    const t = await streamFakeText(
      "Everything above ran inside a real **Linux 7.x kernel on WebAssembly** in your browser tab — completely air-gapped with zero cloud compute.\n\nNotice your `/workspace` changes persist automatically in **IndexedDB**, and the **Changes** tab exports `git apply` patches or writes back directly to a connected local folder. Click **Settings** anytime to plug in an Anthropic, OpenAI, or OpenRouter API key.",
      onTextDelta
    );
    return { text: t, toolCalls: [] };
  }

  // Scenario 2: Web preview server
  if (
    userText.includes("serve") ||
    userText.includes("preview") ||
    userText.includes("dashboard") ||
    userText.includes("8000")
  ) {
    if (roundsSinceUser === 0) {
      const t = await streamFakeText(
        "I’ll start the air-gapped HTTP server inside the Linux sandbox on port `8000` serving `/workspace/web`.",
        onTextDelta
      );
      return {
        text: t,
        toolCalls: [
          {
            id: `demo_${Date.now()}_srv`,
            name: "Bash",
            input: {
              description: "Start air-gapped HTTP server on 127.0.0.1:8000",
              command: "sh /workspace/web/serve.sh",
            },
          },
        ],
      };
    }
    const t = await streamFakeText(
      "The HTTP server is listening on `127.0.0.1:8000` inside the Wasm Linux VM! Switch to the **Preview** tab on the right and click **Reload** to fetch it directly from Linux over `AF_VSOCK`.",
      onTextDelta
    );
    return { text: t, toolCalls: [] };
  }

  // Default Demo Scenario: Run Python unittest suite, find & fix the bug in src/log_analyzer.py, verify!
  if (roundsSinceUser === 0) {
    const t = await streamFakeText(
      "Let me run the Python `unittest` suite inside the air-gapped Alpine Dev sandbox and read `src/log_analyzer.py`.",
      onTextDelta
    );
    return {
      text: t,
      toolCalls: [
        {
          id: `demo_${Date.now()}_test1`,
          name: "Bash",
          input: {
            description: "Run Python unit test suite in Alpine Linux",
            command: "python3 -m unittest discover -s tests -v",
          },
        },
        {
          id: `demo_${Date.now()}_read1`,
          name: "Read",
          input: { path: "/workspace/src/log_analyzer.py" },
        },
      ],
    };
  }

  if (roundsSinceUser === 1) {
    const t = await streamFakeText(
      "Found the bug in `src/log_analyzer.py`: it checks `if status >= 500:`, which misses `4xx` client errors (`401`, `404` in `data/access.log`). Let me patch it with `Edit`.",
      onTextDelta
    );
    return {
      text: t,
      toolCalls: [
        {
          id: `demo_${Date.now()}_edit1`,
          name: "Edit",
          input: {
            path: "/workspace/src/log_analyzer.py",
            old_string: "        # BUG: 4xx client errors (400-499) should also be counted as errors!\n        if status >= 500:",
            new_string: "        # Count both 4xx and 5xx HTTP responses as errors\n        if status >= 400:",
          },
        },
      ],
    };
  }

  if (roundsSinceUser === 2) {
    const t = await streamFakeText(
      "Now let’s re-run `python3 -m unittest discover -s tests -v` in the Linux sandbox to verify the fix.",
      onTextDelta
    );
    return {
      text: t,
      toolCalls: [
        {
          id: `demo_${Date.now()}_test2`,
          name: "Bash",
          input: {
            description: "Re-run Python test suite to verify fix",
            command: "python3 -m unittest discover -s tests -v",
          },
        },
      ],
    };
  }

  const t = await streamFakeText(
    "All Python unit tests pass! Open the **Changes** tab on the right to inspect the `git apply`-compatible patch, download `.patch` / `.tar.gz`, or apply directly back to a local folder.\n\nEverything is persisted in IndexedDB so even a full page reload preserves your work. Click **Settings** to connect Anthropic, OpenAI, OpenRouter, or Ollama.",
    onTextDelta
  );
  return { text: t, toolCalls: [] };
}
