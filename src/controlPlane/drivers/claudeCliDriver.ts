import { summarizeToolInput } from "../../agent/tools";
import type { ToolCallItem } from "../../types";
import { resolveAnthropicCredential } from "../credentials";
import { GUEST_API_PROXY_PORT } from "../vsockApiBridge";
import type { DriverTurnParams, DriverTurnResult, ProviderDriver } from "./types";

const decoder = new TextDecoder();

/**
 * T3 Code-style driver for the REAL official Anthropic Claude Code arm64-musl binary
 * running inside the Wasm Linux sandbox (/opt/agents/bin/claude).
 *
 * All API calls are routed over localhost -> AF_VSOCK -> HostVsockApiBridge,
 * so the real Anthropic API key NEVER enters Linux memory.
 */
export class ClaudeCliDriver implements ProviderDriver {
  public readonly kind = "claude-cli" as const;

  public async runTurn(params: DriverTurnParams): Promise<DriverTurnResult> {
    const { thread, userInput, sandbox, settings, signal, onMessageUpsert, onExternalSessionId } = params;

    const telemetry = sandbox.getTelemetry();
    if (!telemetry.agentClis.claude) {
      throw new Error(
        "Claude Code is not installed in this VM. Open Settings → Providers → Agent CLIs and install it (a one-time 176 MB download from npm)."
      );
    }

    const hasHostKey = resolveAnthropicCredential(settings) !== null;
    if (!hasHostKey && !telemetry.networkEnabled) {
      throw new Error(
        "Claude Code CLI needs either an Anthropic API key in Settings (for air-gapped AF_VSOCK proxy) OR Wisp Networking enabled (to use `claude auth login` OAuth subscription)."
      );
    }

    const args = [
      "-p",
      "--verbose",
      "--output-format",
      "stream-json",
      "--include-partial-messages",
      "--dangerously-skip-permissions",
    ];
    if (thread.model && !thread.model.startsWith("demo") && thread.model !== "default") {
      args.push("--model", thread.model);
    }
    if (thread.externalSessionId) {
      args.push("--resume", thread.externalSessionId);
    }
    args.push(userInput);

    const msgId = `claude_cli_${Date.now()}`;
    let currentText = "";
    const toolMap = new Map<string, ToolCallItem>();
    let capturedSessionId = thread.externalSessionId;

    const pushState = (isStreaming: boolean) => {
      onMessageUpsert({
        id: msgId,
        role: "assistant",
        text: currentText,
        toolCalls: toolMap.size > 0 ? Array.from(toolMap.values()) : undefined,
        timestamp: Date.now(),
        isStreaming,
        driverLabel: hasHostKey ? "claude-cli (AF_VSOCK key)" : "claude-cli (OAuth · Wisp)",
      });
    };

    pushState(true);

    const env: Record<string, string> = {
      HOME: "/home/user",
      PATH: "/run/kw/bin:/usr/local/bin:/opt/agents/bin:/usr/local/sbin:/usr/sbin:/usr/bin:/sbin:/bin",
      LANG: "C.UTF-8",
      LC_ALL: "C.UTF-8",
      TERM: "xterm-256color",
      DISABLE_AUTOUPDATER: "1",
      DISABLE_TELEMETRY: "1",
      DISABLE_ERROR_REPORTING: "1",
      NO_COLOR: "1",
    };
    if (hasHostKey) {
      env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${GUEST_API_PROXY_PORT}/anthropic`;
      env.ANTHROPIC_API_KEY = "sk-ant-host-proxy-isolated";
      env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";
    }

    const proc = await sandbox.spawnPiped("/opt/agents/bin/claude", args, {
      cwd: thread.cwd || "/workspace",
      signal,
      env,
    });

    // Close stdin immediately so non-interactive -p mode never waits on EOF
    await proc.stdin.close().catch(() => {});

    const onAbort = () => proc.kill("SIGTERM");
    signal.addEventListener("abort", onAbort, { once: true });

    let stderrBuf = "";
    const stderrTask = (async () => {
      const reader = proc.stderr.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          stderrBuf += decoder.decode(value, { stream: true });
        }
      } finally {
        reader.releaseLock();
      }
    })();

    const stdoutTask = (async () => {
      const reader = proc.stdout.getReader();
      let buf = "";
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });

          let nl: number;
          while ((nl = buf.indexOf("\n")) !== -1) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (!line) continue;

            let evt: Record<string, unknown>;
            try {
              evt = JSON.parse(line);
            } catch {
              continue;
            }

            if (typeof evt.session_id === "string" && evt.session_id) {
              capturedSessionId = evt.session_id;
              onExternalSessionId?.(evt.session_id);
            }

            // Streaming text deltas & block boundaries (prevents "...tools.Here are..." run-on text)
            if (evt.type === "stream_event") {
              const inner = evt.event as Record<string, unknown> | undefined;
              if (inner?.type === "content_block_start") {
                const blk = inner.content_block as Record<string, unknown> | undefined;
                if (blk?.type === "text" && currentText.length > 0 && !currentText.endsWith("\n")) {
                  currentText += "\n\n";
                  pushState(true);
                }
              } else if (inner?.type === "content_block_delta") {
                const delta = inner.delta as Record<string, unknown> | undefined;
                if (delta?.type === "text_delta" && typeof delta.text === "string") {
                  currentText += delta.text;
                  pushState(true);
                }
              }
            } else if (evt.type === "assistant") {
              const msg = evt.message as { content?: Array<Record<string, unknown>> } | undefined;
              for (const block of msg?.content ?? []) {
                if (block.type === "tool_use") {
                  const id = String(block.id || `tool_${toolMap.size}`);
                  const name = String(block.name || "Tool");
                  const input = (block.input as Record<string, unknown>) || {};
                  toolMap.set(id, {
                    id,
                    name,
                    input,
                    status: "running",
                    summary: summarizeToolInput(name, input),
                    filePath: typeof input.file_path === "string"
                      ? input.file_path
                      : typeof input.path === "string"
                      ? input.path
                      : undefined,
                  });
                  pushState(true);
                } else if (block.type === "text" && typeof block.text === "string" && !currentText) {
                  currentText = block.text;
                  pushState(true);
                }
              }
            } else if (evt.type === "user") {
              const msg = evt.message as { content?: Array<Record<string, unknown>> } | undefined;
              for (const block of msg?.content ?? []) {
                if (block.type === "tool_result") {
                  const id = String(block.tool_use_id || "");
                  const existing = toolMap.get(id);
                  if (existing) {
                    const rawContent = block.content;
                    const text =
                      typeof rawContent === "string"
                        ? rawContent
                        : Array.isArray(rawContent)
                        ? rawContent
                            .map((c) => (typeof c === "object" && c && "text" in c ? String((c as { text: unknown }).text) : JSON.stringify(c)))
                            .join("\n")
                        : JSON.stringify(rawContent ?? "");
                    const isErr = Boolean(block.is_error);
                    existing.status = isErr ? "error" : "done";
                    if (isErr) existing.stderr = text;
                    else existing.stdout = text;
                    pushState(true);
                    sandbox.notifyWorkspaceMutated();
                  }
                }
              }
            } else if (evt.type === "result") {
              if (typeof evt.result === "string" && evt.result && !currentText) {
                currentText = evt.result;
              }
              if (evt.is_error && typeof evt.result === "string") {
                throw new Error(evt.result);
              }
            }
          }
        }
      } finally {
        reader.releaseLock();
      }
    })();

    try {
      await Promise.all([stdoutTask, stderrTask]);
      const ended = await proc.ended;
      sandbox.notifyWorkspaceMutated();
      pushState(false);

      if (ended.type === "exit" && ended.code !== 0 && !signal.aborted) {
        throw new Error(
          `claude CLI exited with code ${ended.code}${stderrBuf.trim() ? `: ${stderrBuf.trim().slice(0, 500)}` : ""}`
        );
      }
      return { externalSessionId: capturedSessionId };
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  }
}
