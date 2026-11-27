import type { SandboxKernel } from "../sandbox/kernelManager";
import type { AgentSettings } from "../types";
import type { DriverKind } from "./contracts";
import {
  DEFAULT_PROVIDER_BASE_URLS,
  resolveAnthropicCredential,
  resolveNativeHarnessCredential,
} from "./credentials";

export interface DiscoveredModel {
  id: string;
  label: string;
  isDefault?: boolean;
}

export interface DriverModelCatalog {
  models: DiscoveredModel[];
  source: string;
  loading?: boolean;
  error?: string;
}

export interface CliAuthStatus {
  claudeLoggedIn: boolean;
  claudeMethod: string;
  codexLoggedIn: boolean;
  codexMethod: string;
}

export const FALLBACK_CLAUDE_MODELS: DiscoveredModel[] = [
  { id: "default", label: "Default (Account Latest)", isDefault: true },
  { id: "opus", label: "opus (Latest Opus alias)" },
  { id: "sonnet", label: "sonnet (Latest Sonnet alias)" },
  { id: "haiku", label: "haiku (Latest Haiku alias)" },
  { id: "fable", label: "fable (Alias)" },
];

export const FALLBACK_CODEX_MODELS: DiscoveredModel[] = [
  { id: "default", label: "Default (Codex Latest)", isDefault: true },
];

const decoder = new TextDecoder();
const encoder = new TextEncoder();

/**
 * Query live auth status of the real arm64 CLIs inside Wasm Linux.
 */
export async function probeCliAuthStatus(sandbox: SandboxKernel): Promise<CliAuthStatus> {
  const status: CliAuthStatus = {
    claudeLoggedIn: false,
    claudeMethod: "none",
    codexLoggedIn: false,
    codexMethod: "none",
  };
  const clis = sandbox.getTelemetry().agentClis;
  if (!sandbox.isReady() || (!clis.claude && !clis.codex)) return status;

  try {
    const res = await sandbox.exec(
      `(/opt/agents/bin/claude auth status 2>/dev/null || echo '{}'); echo "__SEP__"; ([ -s /home/user/.codex/auth.json ] && echo "CODEX_AUTH_OK" || echo "CODEX_AUTH_NONE")`,
      { timeout: 10000 }
    );
    const [claudePart, codexPart] = res.stdout.split("__SEP__");
    try {
      const parsed = JSON.parse((claudePart || "{}").trim()) as {
        loggedIn?: boolean;
        authMethod?: string;
      };
      status.claudeLoggedIn = Boolean(parsed.loggedIn);
      status.claudeMethod = parsed.authMethod || "none";
    } catch {
      // ignore malformed auth json
    }
    if ((codexPart || "").includes("CODEX_AUTH_OK")) {
      status.codexLoggedIn = true;
      status.codexMethod = "oauth/auth.json";
    }
  } catch {
    // ignore probe errors
  }

  return status;
}

/**
 * Query live models directly from the real Codex Rust binary via `codex app-server` JSON-RPC (`model/list`).
 */
export async function discoverCodexCliModels(sandbox: SandboxKernel): Promise<DriverModelCatalog> {
  if (!sandbox.isReady() || !sandbox.getTelemetry().agentClis.codex) {
    return { models: FALLBACK_CODEX_MODELS, source: "waiting for VM" };
  }

  try {
    await sandbox.exec("mkdir -p /home/user/.codex", { timeout: 5000 }).catch(() => {});
    const proc = await sandbox.spawnPiped("/opt/agents/bin/codex", ["app-server"], {
      cwd: "/workspace",
      env: {
        HOME: "/home/user",
        CODEX_HOME: "/home/user/.codex",
      },
    });

    const writer = proc.stdin.getWriter();
    const reader = proc.stdout.getReader();
    const drainErr = (async () => {
      const er = proc.stderr.getReader();
      try {
        while (!(await er.read()).done) {
          // drain stderr
        }
      } finally {
        er.releaseLock();
      }
    })();

    let found: DiscoveredModel[] | null = null;
    const timeout = window.setTimeout(() => proc.kill("SIGTERM"), 9000);

    try {
      await writer.write(
        encoder.encode(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {
              clientInfo: { name: "wasmcode", version: "0.2.0" },
              capabilities: {},
            },
          }) + "\n"
        )
      );

      let buf = "";
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let nl: number;
        while ((nl = buf.indexOf("\n")) !== -1) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          let msg: Record<string, unknown>;
          try {
            msg = JSON.parse(line);
          } catch {
            continue;
          }
          if (msg.id === 1) {
            await writer.write(
              encoder.encode(
                JSON.stringify({ jsonrpc: "2.0", method: "initialized", params: {} }) +
                  "\n" +
                  JSON.stringify({ jsonrpc: "2.0", id: 2, method: "model/list", params: {} }) +
                  "\n"
              )
            );
          } else if (msg.id === 2) {
            const result = msg.result as {
              data?: Array<{ id?: string; model?: string; displayName?: string; isDefault?: boolean }>;
            };
            const list = (result?.data ?? [])
              .filter((m) => m.id || m.model)
              .map((m) => {
                const id = String(m.id || m.model);
                const label = m.displayName ? `${m.displayName}${m.isDefault ? " (default)" : ""}` : id;
                return { id, label, isDefault: Boolean(m.isDefault) };
              });
            if (list.length > 0) {
              found = [{ id: "default", label: "Default (Codex Auto)", isDefault: true }, ...list];
            }
            proc.kill("SIGTERM");
            break;
          }
        }
        if (found) break;
      }
    } finally {
      window.clearTimeout(timeout);
      reader.releaseLock();
      writer.releaseLock();
      await proc.stdin.close().catch(() => {});
      await drainErr.catch(() => {});
    }

    if (found && found.length > 0) {
      return { models: found, source: "live · codex app-server" };
    }
  } catch (err) {
    return {
      models: FALLBACK_CODEX_MODELS,
      source: "fallback",
      error: err instanceof Error ? err.message : String(err),
    };
  }

  return { models: FALLBACK_CODEX_MODELS, source: "fallback" };
}

/**
 * Query live models from Anthropic API (via host API key OR inside Linux via OAuth credentials),
 * merged with Claude CLI's real latest aliases (`default`, `opus`, `sonnet`, `haiku`, `fable`).
 */
export async function discoverClaudeCliModels(
  sandbox: SandboxKernel,
  settings: AgentSettings
): Promise<DriverModelCatalog> {
  const anthCred = resolveAnthropicCredential(settings);

  // Path 1: Host Anthropic API key -> direct browser fetch to /v1/models
  if (anthCred) {
    try {
      const resp = await fetch(`${anthCred.baseUrl}/v1/models?limit=40`, {
        headers: {
          "x-api-key": anthCred.apiKey,
          "anthropic-version": "2023-06-01",
          "anthropic-dangerous-direct-browser-access": "true",
        },
      });
      if (resp.ok) {
        const json = (await resp.json()) as {
          data?: Array<{ id: string; display_name?: string }>;
        };
        const apiModels: DiscoveredModel[] = (json.data ?? []).map((m) => ({
          id: m.id,
          label: m.display_name ? `${m.display_name} (${m.id})` : m.id,
        }));
        if (apiModels.length > 0) {
          return {
            models: [...FALLBACK_CLAUDE_MODELS, ...apiModels],
            source: "live · anthropic /v1/models",
          };
        }
      }
    } catch {
      // fall through to OAuth probe or aliases
    }
  }

  // Path 2: Inside Wasm Linux using persisted Claude OAuth token over Wisp!
  if (sandbox.isReady() && sandbox.getTelemetry().networkEnabled) {
    try {
      const probe = await sandbox.exec(
        `node -e '
const fs = require("node:fs");
const p = "/home/user/.claude/.credentials.json";
if (!fs.existsSync(p)) process.exit(0);
const creds = JSON.parse(fs.readFileSync(p, "utf8"));
const tok = creds?.claudeAiOauth?.accessToken;
if (!tok) process.exit(0);
fetch("https://api.anthropic.com/v1/models?limit=40", {
  headers: {
    "authorization": "Bearer " + tok,
    "anthropic-version": "2023-06-01",
    "anthropic-beta": "oauth-2025-04-20"
  }
}).then(r => r.ok ? r.text() : "").then(t => { if (t) process.stdout.write(t); }).catch(() => {});
'`,
        { timeout: 10000 }
      );
      if (probe.stdout.trim().startsWith("{")) {
        const json = JSON.parse(probe.stdout) as {
          data?: Array<{ id: string; display_name?: string }>;
        };
        const apiModels: DiscoveredModel[] = (json.data ?? []).map((m) => ({
          id: m.id,
          label: m.display_name ? `${m.display_name} (${m.id})` : m.id,
        }));
        if (apiModels.length > 0) {
          return {
            models: [...FALLBACK_CLAUDE_MODELS, ...apiModels],
            source: "live · claude oauth /v1/models",
          };
        }
      }
    } catch {
      // fall back to aliases
    }
  }

  return {
    models: FALLBACK_CLAUDE_MODELS,
    source: "claude cli aliases",
  };
}

/**
 * Query live models for the fast Browser Harness provider (Anthropic / OpenAI / OpenRouter / Ollama).
 */
export async function discoverNativeHarnessModels(
  settings: AgentSettings
): Promise<DriverModelCatalog> {
  if (settings.provider === "demo") {
    return {
      models: [{ id: "demo-scripted", label: "Demo Scripted Agent (No Key)", isDefault: true }],
      source: "built-in demo",
    };
  }

  if (settings.provider === "anthropic") {
    const cred = resolveNativeHarnessCredential(settings);
    if (!cred) {
      return { models: FALLBACK_CLAUDE_MODELS.slice(1), source: "add anthropic key for live list" };
    }
    try {
      const resp = await fetch(`${cred.baseUrl}/v1/models?limit=40`, {
        headers: {
          "x-api-key": cred.apiKey,
          "anthropic-version": "2023-06-01",
          "anthropic-dangerous-direct-browser-access": "true",
        },
      });
      if (resp.ok) {
        const json = (await resp.json()) as { data?: Array<{ id: string; display_name?: string }> };
        const models = (json.data ?? []).map((m, i) => ({
          id: m.id,
          label: m.display_name ? `${m.display_name}` : m.id,
          isDefault: i === 0,
        }));
        if (models.length > 0) return { models, source: "live · anthropic /v1/models" };
      }
    } catch {
      // fall through
    }
    return { models: FALLBACK_CLAUDE_MODELS.slice(1), source: "anthropic fallback" };
  }

  if (settings.provider === "openrouter") {
    try {
      const cred = resolveNativeHarnessCredential(settings);
      const base =
        cred?.baseUrl ||
        settings.baseUrl.trim().replace(/\/+$/, "") ||
        DEFAULT_PROVIDER_BASE_URLS.openrouter;
      const resp = await fetch(`${base}/models`);
      if (resp.ok) {
        const json = (await resp.json()) as {
          data?: Array<{ id: string; name?: string; created?: number }>;
        };
        const interesting = (json.data ?? [])
          .filter((m) => /^(anthropic|openai|google|deepseek|qwen)\//.test(m.id))
          .sort((a, b) => (b.created ?? 0) - (a.created ?? 0))
          .slice(0, 45)
          .map((m, i) => ({ id: m.id, label: m.name || m.id, isDefault: i === 0 }));
        if (interesting.length > 0) {
          return { models: interesting, source: "live · openrouter /models" };
        }
      }
    } catch {
      // fall through
    }
  }

  // OpenAI or Custom OpenAI-compatible (Ollama / LM Studio)
  try {
    const cred = resolveNativeHarnessCredential(settings);
    if (!cred) {
      return {
        models: [{ id: settings.model || "default", label: settings.model || "default", isDefault: true }],
        source: "configured model",
      };
    }
    const headers: Record<string, string> = {};
    if (cred.apiKey) headers.authorization = `Bearer ${cred.apiKey}`;
    const resp = await fetch(`${cred.baseUrl}/models`, { headers });
    if (resp.ok) {
      const json = (await resp.json()) as { data?: Array<{ id: string; created?: number }> };
      let list = json.data ?? [];
      if (settings.provider === "openai") {
        list = list
          .filter((m) => /^(gpt-|o\d|codex)/i.test(m.id) && !/(audio|realtime|tts|whisper|embedding|moderation|image)/i.test(m.id))
          .sort((a, b) => (b.created ?? 0) - (a.created ?? 0));
      }
      const models = list.slice(0, 45).map((m, i) => ({
        id: m.id,
        label: m.id,
        isDefault: i === 0,
      }));
      if (models.length > 0) {
        return { models, source: `live · ${settings.provider} /models` };
      }
    }
  } catch {
    // ignore fetch failures
  }

  return {
    models: [{ id: settings.model || "default", label: settings.model || "default", isDefault: true }],
    source: "configured model",
  };
}

export async function discoverAllDriverCatalogs(
  sandbox: SandboxKernel,
  settings: AgentSettings
): Promise<Record<DriverKind, DriverModelCatalog>> {
  const [claude, codex, native] = await Promise.all([
    discoverClaudeCliModels(sandbox, settings),
    discoverCodexCliModels(sandbox),
    discoverNativeHarnessModels(settings),
  ]);
  return {
    "claude-cli": claude,
    "codex-cli": codex,
    "native-harness": native,
  };
}
