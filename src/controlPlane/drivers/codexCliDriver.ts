import type { ToolCallItem } from "../../types";
import { GUEST_API_PROXY_PORT } from "../vsockApiBridge";
import type { DriverTurnParams, DriverTurnResult, ProviderDriver } from "./types";

const decoder = new TextDecoder();

/**
 * T3 Code-style driver for the REAL official OpenAI Codex arm64-musl Rust binary
 * running inside the Wasm Linux sandbox (/opt/agents/bin/codex).
 *
 * Uses `codex exec --json` / `codex exec resume <thread_id> --json` over stdio pipes,
 * with all OpenAI API requests routed through localhost -> AF_VSOCK -> HostVsockApiBridge.
 */
export class CodexCliDriver implements ProviderDriver {
  public readonly kind = "codex-cli" as const;

  public async runTurn(params: DriverTurnParams): Promise<DriverTurnResult> {
    const { thread, userInput, sandbox, settings, signal, onMessageUpsert, onExternalSessionId } = params;

    const telemetry = sandbox.getTelemetry();
    if (!telemetry.agentsMounted) {
      throw new Error(
        "Real Codex CLI binary is not mounted (/opt/agents/bin/codex). Enable 'Mount Real Agent CLIs' in Settings and reboot."
      );
    }

    const hasHostKey = Boolean(
      settings.openaiApiKey.trim() ||
        ((settings.provider === "openai" || settings.provider === "openrouter" || settings.provider === "custom") &&
          (settings.apiKey.trim() || settings.provider === "custom"))
    );
    if (!hasHostKey && !telemetry.networkEnabled) {
      throw new Error(
        "Codex CLI needs either an OpenAI API key in Settings (for air-gapped AF_VSOCK proxy) OR Wisp Networking enabled (to use `codex login` OAuth subscription)."
      );
    }

    const providerFlag = hasHostKey ? ["-c", 'model_provider="host_vsock"'] : [];

    const args: string[] = thread.externalSessionId
      ? [
          "exec",
          "resume",
          thread.externalSessionId,
          "--json",
          ...providerFlag,
          "--disable",
          "responses_websockets",
          "--disable",
          "responses_websockets_v2",
          "--dangerously-bypass-approvals-and-sandbox",
          "--skip-git-repo-check",
          userInput,
        ]
      : [
          "exec",
          "--json",
          ...providerFlag,
          "--disable",
          "responses_websockets",
          "--disable",
          "responses_websockets_v2",
          "--dangerously-bypass-approvals-and-sandbox",
          "--skip-git-repo-check",
          "-C",
          thread.cwd || "/workspace",
          ...(thread.model && !thread.model.startsWith("demo") && thread.model !== "default"
            ? ["-m", thread.model]
            : []),
          userInput,
        ];

    const msgId = `codex_cli_${Date.now()}`;
    let currentText = "";
    const toolMap = new Map<string, ToolCallItem>();
    let capturedThreadId = thread.externalSessionId;

    const pushState = (isStreaming: boolean) => {
      onMessageUpsert({
        id: msgId,
        role: "assistant",
        text: currentText,
        toolCalls: toolMap.size > 0 ? Array.from(toolMap.values()) : undefined,
        timestamp: Date.now(),
        isStreaming,
        driverLabel: hasHostKey ? "codex-cli (AF_VSOCK key)" : "codex-cli (OAuth · Wisp)",
      });
    };

    pushState(true);

    // Ensure host_vsock provider block is present in config.toml without clobbering OAuth auth.json
    const codexConfig = [
      `[model_providers.host_vsock]`,
      `name = "Host VSOCK OpenAI Bridge"`,
      `base_url = "http://127.0.0.1:${GUEST_API_PROXY_PORT}/openai/v1"`,
      `env_key = "OPENAI_API_KEY"`,
      `wire_api = "responses"`,
      `supports_websockets = false`,
      ``,
      `[projects."/workspace"]`,
      `trust_level = "trusted"`,
    ].join("\n");

    await sandbox
      .exec("mkdir -p /home/user/.codex && cat > /home/user/.codex/config.toml", {
        input: codexConfig + "\n",
        signal,
      })
      .catch(() => {});

    const env: Record<string, string> = {
      HOME: "/home/user",
      CODEX_HOME: "/home/user/.codex",
      PATH: "/run/kw/bin:/usr/local/bin:/opt/agents/bin:/usr/local/sbin:/usr/sbin:/usr/bin:/sbin:/bin",
      LANG: "C.UTF-8",
      LC_ALL: "C.UTF-8",
      TERM: "xterm-256color",
      NO_COLOR: "1",
    };
    if (hasHostKey) {
      env.OPENAI_API_KEY = "sk-host-proxy-isolated";
    }

    const proc = await sandbox.spawnPiped("/opt/agents/bin/codex", args, {
      cwd: thread.cwd || "/workspace",
      signal,
      env,
    });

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

            if (evt.type === "thread.started" && typeof evt.thread_id === "string") {
              capturedThreadId = evt.thread_id;
              onExternalSessionId?.(evt.thread_id);
            } else if (
              evt.type === "item.started" ||
              evt.type === "item.updated" ||
              evt.type === "item.completed"
            ) {
              const item = evt.item as Record<string, unknown> | undefined;
              if (!item) continue;
              const itemId = String(item.id || `codex_item_${toolMap.size}`);
              const itemType = String(item.type || "");

              if (itemType === "agent_message" && typeof item.text === "string") {
                currentText = item.text;
                pushState(true);
              } else if (itemType === "command_execution") {
                const cmd = String(item.command || "");
                const status =
                  evt.type === "item.completed"
                    ? item.exit_code === 0 || item.exit_code === undefined
                      ? "done"
                      : "error"
                    : "running";
                toolMap.set(itemId, {
                  id: itemId,
                  name: "Bash",
                  input: { command: cmd },
                  status,
                  summary: cmd.slice(0, 90),
                  stdout: typeof item.aggregated_output === "string" ? item.aggregated_output : undefined,
                  exitCode: typeof item.exit_code === "number" ? item.exit_code : null,
                });
                pushState(true);
                if (evt.type === "item.completed") sandbox.notifyWorkspaceMutated();
              } else if (itemType === "file_change") {
                const changes = Array.isArray(item.changes)
                  ? (item.changes as Array<{ path?: string; kind?: string }>)
                  : [];
                const summary = changes.map((c) => `${c.kind || "edit"} ${c.path || ""}`).join(", ");
                toolMap.set(itemId, {
                  id: itemId,
                  name: "Edit",
                  input: { changes },
                  status: evt.type === "item.completed" ? "done" : "running",
                  summary: summary || "Workspace file changes",
                  stdout: summary,
                  filePath: changes[0]?.path,
                });
                pushState(true);
                if (evt.type === "item.completed") sandbox.notifyWorkspaceMutated();
              }
            } else if (evt.type === "turn.failed" || evt.type === "error") {
              const errObj = evt.error as { message?: string } | undefined;
              const msg =
                typeof evt.message === "string"
                  ? evt.message
                  : errObj?.message || JSON.stringify(evt);
              throw new Error(msg);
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
          `codex CLI exited with code ${ended.code}${stderrBuf.trim() ? `: ${stderrBuf.trim().slice(0, 500)}` : ""}`
        );
      }
      return { externalSessionId: capturedThreadId };
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  }
}
