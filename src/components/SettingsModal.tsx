import { useState } from "react";
import {
  CheckCircle2,
  Cpu,
  Database,
  Download,
  KeyRound,
  Palette,
  RefreshCw,
  Shield,
  Terminal,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { DEFAULT_PROVIDER_BASE_URLS } from "../controlPlane/credentials";
import type { CliAuthStatus, DriverModelCatalog } from "../controlPlane/modelDiscovery";
import type { DriverKind } from "../controlPlane/contracts";
import {
  BUILT_IN_THEMES,
  parseImportedThemeJson,
  resolveActiveTheme,
  type AppearancePreference,
  type ThemeSettingsState,
} from "../theme/themes";
import type { AgentCliId, AgentInstallProgress } from "../sandbox/agentInstall";
import type { AgentSettings, CpuPreference, DistroProfile, KernelTelemetry, ProviderKind } from "../types";
import { AgentCliPanel } from "./AgentCliPanel";

interface SettingsModalProps {
  settings: AgentSettings;
  themeState: ThemeSettingsState;
  authStatus: CliAuthStatus;
  modelCatalogs: Record<DriverKind, DriverModelCatalog>;
  telemetry: KernelTelemetry;
  onInstallAgentCli: (
    id: AgentCliId,
    opts: { onProgress: (p: AgentInstallProgress) => void; signal: AbortSignal }
  ) => Promise<void>;
  onRemoveAgentCli: (id: AgentCliId) => Promise<void>;
  onThemeChange: (next: ThemeSettingsState) => void;
  onRefreshModels: () => void;
  onRunInTerminal: (cmd: string) => void;
  onSave: (next: AgentSettings, needsReboot: boolean) => void;
  onFactoryWipe: () => void;
  onClose: () => void;
}

type SettingsTab = "providers" | "appearance" | "sandbox" | "storage";

export function SettingsModal({
  settings,
  themeState,
  authStatus,
  modelCatalogs,
  telemetry,
  onInstallAgentCli,
  onRemoveAgentCli,
  onThemeChange,
  onRefreshModels,
  onRunInTerminal,
  onSave,
  onFactoryWipe,
  onClose,
}: SettingsModalProps) {
  const [tab, setTab] = useState<SettingsTab>("providers");
  const [draft, setDraft] = useState<AgentSettings>(settings);
  const [themeError, setThemeError] = useState<string | null>(null);

  const allThemes = [...BUILT_IN_THEMES, ...themeState.customThemes];
  const activeTheme = resolveActiveTheme(themeState);

  const handleProviderChange = (provider: ProviderKind) => {
    setDraft((prev) => ({
      ...prev,
      provider,
      baseUrl: provider === "demo" ? "" : DEFAULT_PROVIDER_BASE_URLS[provider],
    }));
  };

  const handleExportTheme = () => {
    const json = JSON.stringify(activeTheme, null, 2);
    const blob = new Blob([json], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${activeTheme.id}-theme.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleImportTheme = async (file: File) => {
    try {
      const raw = await file.text();
      const parsed = parseImportedThemeJson(raw);
      setThemeError(null);
      const others = themeState.customThemes.filter((t) => t.id !== parsed.id);
      onThemeChange({
        ...themeState,
        themeId: parsed.id,
        appearance: parsed.appearance,
        customThemes: [...others, parsed],
      });
    } catch (err) {
      setThemeError(err instanceof Error ? err.message : String(err));
    }
  };

  const needsReboot =
    draft.enableNetwork !== settings.enableNetwork ||
    draft.wispUrl !== settings.wispUrl ||
    draft.memoryMiB !== settings.memoryMiB ||
    draft.cpus !== settings.cpus ||
    draft.distro !== settings.distro ||
    draft.persistLinuxDisk !== settings.persistLinuxDisk ||
    draft.enableRealClis !== settings.enableRealClis;

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card" style={{ maxWidth: 680 }} onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <span>Settings</span>
          <button className="btn-icon" onClick={onClose}>
            <X size={15} />
          </button>
        </div>

        <div className="modal-split">
          <nav className="modal-nav">
            <button
              className={`modal-nav-btn ${tab === "providers" ? "active" : ""}`}
              onClick={() => setTab("providers")}
            >
              <KeyRound size={14} />
              <span>Providers</span>
            </button>
            <button
              className={`modal-nav-btn ${tab === "appearance" ? "active" : ""}`}
              onClick={() => setTab("appearance")}
            >
              <Palette size={14} />
              <span>Appearance</span>
            </button>
            <button
              className={`modal-nav-btn ${tab === "sandbox" ? "active" : ""}`}
              onClick={() => setTab("sandbox")}
            >
              <Cpu size={14} />
              <span>Sandbox VM</span>
            </button>
            <button
              className={`modal-nav-btn ${tab === "storage" ? "active" : ""}`}
              onClick={() => setTab("storage")}
            >
              <Database size={14} />
              <span>Storage</span>
            </button>
          </nav>

          <div className="modal-content">
            {tab === "providers" && (
              <>
                {/* Live CLI Auth & Discovered Models Card */}
                <div className="stat-card" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
                    <span className="stat-label">LIVE CLI AUTH &amp; MODEL DISCOVERY</span>
                    <button className="btn btn-xs" onClick={onRefreshModels}>
                      <RefreshCw size={11} /> Refresh Models
                    </button>
                  </div>

                  <div className="auth-row" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", fontSize: 12 }}>
                    <span className="auth-row-label" style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                      <span className="driver-pill claude-cli">claude</span>
                      {authStatus.claudeLoggedIn ? (
                        <span style={{ color: "var(--green)", display: "inline-flex", alignItems: "center", gap: 4 }}>
                          <CheckCircle2 size={12} /> OAuth ({authStatus.claudeMethod})
                        </span>
                      ) : draft.anthropicApiKey.trim() ? (
                        <span style={{ color: "var(--green)" }}>Host API Key</span>
                      ) : (
                        <span style={{ color: "var(--text-dim)" }}>Not signed in</span>
                      )}
                      <span style={{ color: "var(--text-dim)", fontFamily: "var(--font-mono)", fontSize: 10.5 }}>
                        · {modelCatalogs["claude-cli"].models.length} models ({modelCatalogs["claude-cli"].source})
                      </span>
                    </span>
                    <button
                      className="btn btn-xs"
                      onClick={() => {
                        onClose();
                        onRunInTerminal("claude auth login\n");
                      }}
                    >
                      <Terminal size={11} /> Login
                    </button>
                  </div>

                  <div className="auth-row" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", fontSize: 12 }}>
                    <span className="auth-row-label" style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                      <span className="driver-pill codex-cli">codex</span>
                      {authStatus.codexLoggedIn ? (
                        <span style={{ color: "var(--green)", display: "inline-flex", alignItems: "center", gap: 4 }}>
                          <CheckCircle2 size={12} /> Signed in
                        </span>
                      ) : draft.openaiApiKey.trim() ? (
                        <span style={{ color: "var(--green)" }}>Host API Key</span>
                      ) : (
                        <span style={{ color: "var(--text-dim)" }}>Not signed in</span>
                      )}
                      <span style={{ color: "var(--text-dim)", fontFamily: "var(--font-mono)", fontSize: 10.5 }}>
                        · {modelCatalogs["codex-cli"].models.length} models ({modelCatalogs["codex-cli"].source})
                      </span>
                    </span>
                    <button
                      className="btn btn-xs"
                      onClick={() => {
                        onClose();
                        onRunInTerminal("codex login --device-auth\n");
                      }}
                    >
                      <Terminal size={11} /> Login
                    </button>
                  </div>
                </div>

                <AgentCliPanel telemetry={telemetry} onInstall={onInstallAgentCli} onRemove={onRemoveAgentCli} />

                <div className="field-note" style={{ display: "flex", alignItems: "flex-start", gap: 6, color: "var(--text-muted)", lineHeight: 1.45 }}>
                  <Shield size={13} color="var(--green)" style={{ flexShrink: 0, marginTop: 2 }} />
                  <span>
                    Host API keys stay in browser localStorage and are never readable from Linux memory,
                    though guest processes can call allowlisted LLM endpoints through{" "}
                    <code>127.0.0.1:4100</code> while the VM is running. In OAuth mode (
                    <code>claude auth login</code> / <code>codex login</code>), OAuth tokens are stored
                    inside the guest filesystem (and persisted in the IndexedDB ext4 overlay).
                  </span>
                </div>

                <div className="field">
                  <label>Anthropic API Key (optional if signed in via `claude auth login`)</label>
                  <input
                    type="password"
                    placeholder="sk-ant-..."
                    value={draft.anthropicApiKey}
                    onChange={(e) => setDraft({ ...draft, anthropicApiKey: e.target.value })}
                  />
                </div>

                <div className="field">
                  <label>OpenAI API Key (optional if signed in via `codex login`)</label>
                  <input
                    type="password"
                    placeholder="sk-..."
                    value={draft.openaiApiKey}
                    onChange={(e) => setDraft({ ...draft, openaiApiKey: e.target.value })}
                  />
                </div>

                <div style={{ borderTop: "1px solid var(--border)", paddingTop: 12, display: "flex", flexDirection: "column", gap: 10 }}>
                  <div className="field">
                    <label>Browser Harness Provider</label>
                    <select
                      value={draft.provider}
                      onChange={(e) => handleProviderChange(e.target.value as ProviderKind)}
                    >
                      <option value="demo">Built-in Demo (No Key Needed)</option>
                      <option value="anthropic">Anthropic (Direct Browser)</option>
                      <option value="openrouter">OpenRouter (Live Catalog)</option>
                      <option value="openai">OpenAI</option>
                      <option value="custom">Custom OpenAI-Compatible (Ollama / LM Studio)</option>
                    </select>
                  </div>

                  {(draft.provider === "openrouter" || draft.provider === "custom") && (
                    <div className="field">
                      <label>OpenRouter / Custom API Key</label>
                      <input
                        type="password"
                        placeholder="sk-or-... (leave blank for local Ollama)"
                        value={draft.apiKey}
                        onChange={(e) => setDraft({ ...draft, apiKey: e.target.value })}
                      />
                    </div>
                  )}

                  {draft.provider !== "demo" && (
                    <div className="field">
                      <label>API Base URL</label>
                      <input
                        type="text"
                        value={draft.baseUrl}
                        onChange={(e) => setDraft({ ...draft, baseUrl: e.target.value })}
                      />
                    </div>
                  )}
                </div>
              </>
            )}

            {tab === "appearance" && (
              <>
                <div className="field">
                  <label>Appearance</label>
                  <div style={{ display: "flex", gap: 6 }}>
                    {(["dark", "light", "system"] as AppearancePreference[]).map((mode) => (
                      <button
                        key={mode}
                        className={`btn btn-xs ${themeState.appearance === mode ? "btn-primary" : ""}`}
                        onClick={() => {
                          const nextThemeId =
                            mode === "light" && activeTheme.appearance !== "light"
                              ? "paper"
                              : mode === "dark" && activeTheme.appearance === "light"
                              ? "obsidian"
                              : themeState.themeId;
                          onThemeChange({ ...themeState, appearance: mode, themeId: nextThemeId });
                        }}
                      >
                        {mode.charAt(0).toUpperCase() + mode.slice(1)}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="field">
                  <label>Theme Preset (syncs UI &amp; Linux Terminal live)</label>
                  <div className="theme-grid">
                    {allThemes.map((t) => (
                      <button
                        key={t.id}
                        className={`theme-card ${activeTheme.id === t.id ? "active" : ""}`}
                        onClick={() =>
                          onThemeChange({
                            ...themeState,
                            themeId: t.id,
                            appearance: t.appearance,
                          })
                        }
                      >
                        <div>
                          <div style={{ fontWeight: 600, fontSize: 12, color: "var(--text)" }}>
                            {t.name}
                          </div>
                          <div style={{ fontSize: 10.5, color: "var(--text-dim)" }}>
                            {t.appearance}
                          </div>
                        </div>
                        <div className="theme-swatches">
                          <span className="theme-dot" style={{ background: t.vars["--bg"] }} />
                          <span className="theme-dot" style={{ background: t.vars["--bg-surface"] }} />
                          <span className="theme-dot" style={{ background: t.vars["--accent"] }} />
                        </div>
                      </button>
                    ))}
                  </div>
                </div>

                <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <label className="btn btn-xs" style={{ cursor: "pointer" }}>
                    <Upload size={11} /> Import Theme JSON
                    <input
                      type="file"
                      accept=".json,application/json"
                      style={{ display: "none" }}
                      onChange={(e) => {
                        const f = e.target.files?.[0];
                        if (f) void handleImportTheme(f);
                        e.target.value = "";
                      }}
                    />
                  </label>
                  <button className="btn btn-xs" onClick={handleExportTheme}>
                    <Download size={11} /> Export Current JSON
                  </button>
                </div>
                {themeError && (
                  <div className="field-note" style={{ color: "var(--red)" }}>
                    {themeError}
                  </div>
                )}

                <div className="field">
                  <label>Custom CSS Overrides (applied live; @import blocked)</label>
                  <textarea
                    rows={4}
                    spellCheck={false}
                    placeholder={`:root {\n  --radius: 12px;\n}`}
                    value={themeState.customCss}
                    onChange={(e) => onThemeChange({ ...themeState, customCss: e.target.value })}
                    style={{
                      background: "var(--code-bg)",
                      border: "1px solid var(--border-strong)",
                      borderRadius: 8,
                      padding: "8px 10px",
                      fontFamily: "var(--font-mono)",
                      fontSize: 11.5,
                      color: "var(--text)",
                      resize: "vertical",
                    }}
                  />
                </div>
              </>
            )}

            {tab === "sandbox" && (
              <>
                <div className="field">
                  <label>Linux Root Image (HTTP Range EROFS)</label>
                  <select
                    value={draft.distro}
                    onChange={(e) => setDraft({ ...draft, distro: e.target.value as DistroProfile })}
                  >
                    <option value="alpine-dev">
                      Alpine Dev (Python 3.14 · pip · Node 24 · GCC 15 · Git · rg · strace)
                    </option>
                    <option value="alpine-minimal">Alpine Minimal (4 MiB busybox)</option>
                  </select>
                </div>

                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
                  <div className="field">
                    <label>Guest Memory</label>
                    <select
                      value={draft.memoryMiB}
                      onChange={(e) => setDraft({ ...draft, memoryMiB: Number(e.target.value) })}
                    >
                      <option value={512}>512 MiB</option>
                      <option value={1024}>1024 MiB (recommended)</option>
                      <option value={1536}>1536 MiB</option>
                      <option value={2048}>2048 MiB (max wasm32)</option>
                    </select>
                  </div>

                  <div className="field">
                    <label>CPU Cores (SMP)</label>
                    <select
                      value={String(draft.cpus)}
                      onChange={(e) => {
                        const v = e.target.value;
                        setDraft({
                          ...draft,
                          cpus: (v === "auto" ? "auto" : Number(v)) as CpuPreference,
                        });
                      }}
                    >
                      <option value="auto">Auto SMP (2–4 cores)</option>
                      <option value="1">1 core</option>
                      <option value="2">2 cores</option>
                      <option value="4">4 cores</option>
                    </select>
                  </div>
                </div>

                <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12.5, cursor: "pointer" }}>
                  <input
                    type="checkbox"
                    checked={draft.enableRealClis}
                    onChange={(e) => setDraft({ ...draft, enableRealClis: e.target.checked })}
                  />
                  <span>Mount the optional agents.erofs image at /opt/agents when this build hosts one</span>
                </label>

                <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12.5, cursor: "pointer" }}>
                  <input
                    type="checkbox"
                    checked={draft.enableNetwork}
                    onChange={(e) => setDraft({ ...draft, enableNetwork: e.target.checked })}
                  />
                  <span>Enable Wisp Networking (required for OAuth login, pip, npm, apk)</span>
                </label>

                {draft.enableNetwork && (
                  <div className="field">
                    <label>Wisp Relay URL (optional — leave blank for build/default relay)</label>
                    <input
                      type="text"
                      placeholder="wss://your-wisp-relay.example.com/ (default: unkernel relay)"
                      value={draft.wispUrl}
                      onChange={(e) => setDraft({ ...draft, wispUrl: e.target.value })}
                    />
                    <div className="field-note">
                      The default public relay only accepts allowlisted origins. Custom deployments (including
                      GitHub Pages) should configure their own Wisp server here or via <code>VITE_WISP_URL</code>.
                    </div>
                  </div>
                )}

                {needsReboot && (
                  <div className="field-note" style={{ color: "var(--amber)" }}>
                    Saving will reboot the Linux VM (your `/workspace` files and threads are preserved).
                  </div>
                )}
              </>
            )}

            {tab === "storage" && (
              <>
                <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12.5, cursor: "pointer" }}>
                  <input
                    type="checkbox"
                    checked={draft.persistLinuxDisk}
                    onChange={(e) => setDraft({ ...draft, persistLinuxDisk: e.target.checked })}
                  />
                  <span>Persist Linux ext4 overlay disk in IndexedDB (keeps OAuth logins &amp; apk installs)</span>
                </label>

                <div className="field-note">
                  All `/workspace` files, diff baselines, snapshots, and threads automatically persist in your
                  browser’s IndexedDB (`browser-claude-code-db`).
                </div>

                <div
                  style={{
                    marginTop: 8,
                    padding: 12,
                    borderRadius: 9,
                    border: "1px solid rgba(248, 113, 113, 0.25)",
                    background: "rgba(248, 113, 113, 0.05)",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 12,
                  }}
                >
                  <div>
                    <div style={{ fontWeight: 600, fontSize: 12.5, color: "var(--red)" }}>
                      Factory Wipe Sandbox
                    </div>
                    <div className="field-note">
                      Deletes all persisted workspace files, threads, snapshots, and the Linux ext4 overlay disk.
                    </div>
                  </div>
                  <button
                    className="btn btn-danger btn-xs"
                    onClick={() => {
                      if (
                        window.confirm(
                          "Wipe all persisted /workspace files, threads, snapshots, and Linux root disk in IndexedDB?"
                        )
                      ) {
                        onFactoryWipe();
                      }
                    }}
                  >
                    <Trash2 size={12} /> Wipe All
                  </button>
                </div>
              </>
            )}
          </div>
        </div>

        <div className="modal-footer">
          <span className="field-note kbd-hint">Shortcuts: ⌘K Palette · ⌘B Sidebar · ⌘J Terminal · ⌘, Settings</span>
          <div style={{ display: "flex", gap: 8 }}>
            <button className="btn" onClick={onClose}>
              Cancel
            </button>
            <button className="btn btn-primary" onClick={() => onSave(draft, needsReboot)}>
              {needsReboot ? "Save & Reboot VM" : "Save"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
