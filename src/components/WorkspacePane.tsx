import { useCallback, useEffect, useRef, useState } from "react";
import {
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  Activity,
  Download,
  ExternalLink,
  FileCode2,
  GitBranch,
  Globe,
  History,
  Package,
  Radio,
  RefreshCw,
  Save,
  Snowflake,
  Sparkles,
  Terminal as TermIcon,
  Undo2,
  Upload,
  X,
  Zap,
} from "lucide-react";
import type { ProxyLogEntry } from "../controlPlane/vsockApiBridge";
import type { SandboxKernel } from "../sandbox/kernelManager";
import { countSnapshotEntries } from "../sandbox/workspaceArchive";
import type { TerminalPalette } from "../theme/themes";
import type {
  CanvasArtifact,
  FrozenVmInfo,
  HostCommandLog,
  KernelTelemetry,
  WorkspaceFileChange,
  WorkspaceSnapshot,
} from "../types";
import { ChangesView } from "./ChangesView";
import { TerminalView } from "./TerminalView";

export type WorkbenchTab = "terminal" | "editor" | "changes" | "preview" | "inspector";

interface WorkspacePaneProps {
  width: number;
  sandbox: SandboxKernel;
  telemetry: KernelTelemetry;
  bootNonce: number;
  activeTab: WorkbenchTab;
  selectedFile: string | null;
  fileRevision: number;
  changes: WorkspaceFileChange[];
  snapshots: WorkspaceSnapshot[];
  canvasArtifacts: CanvasArtifact[];
  activeCanvasId: string | null;
  previewMode: "http" | "canvas";
  previewUrlOverride: string | null;
  hostCommandLogs: HostCommandLog[];
  frozenVm: FrozenVmInfo | null;
  repoName: string | null;
  hasLocalHandle: boolean;
  logs: string[];
  proxyLogs: ProxyLogEntry[];
  terminalPalette: TerminalPalette;
  onRegisterTerminalSender?: (fn: (cmd: string) => void) => void;
  onTerminalReady?: () => void;
  onTabChange: (tab: WorkbenchTab) => void;
  onPreviewModeChange: (mode: "http" | "canvas") => void;
  onSelectCanvasId: (id: string) => void;
  onRestoreSnapshot: (snap: WorkspaceSnapshot) => void;
  onFreezeVm: () => Promise<void>;
  onResumeVm: () => Promise<void>;
  onDownloadFrozenVm: () => void;
  onExportCapsule: () => void;
  onImportCapsuleFile: (file: File) => void;
  onCloseDrawer: () => void;
  onOpenFile: (path: string) => void;
  onSaveFile: (path: string, content: string) => void;
  onRevertFile: (relPath: string) => void;
  onApplyToLocalFolder: () => Promise<void>;
  onDownloadTarGz: () => Promise<void>;
}

const DEMO_CANVAS_CMD = `python3 -c '
bars = [("Python 3.14", 94, "#4ade80"), ("GCC 15 aarch64", 88, "#60a5fa"), ("Node 24", 82, "#fbbf24"), ("Ripgrep SIMD", 97, "#c084fc")]
rows = "".join(f"""<div style="margin:12px 0"><div style="display:flex;justify-content:space-between;font-size:13px;margin-bottom:4px"><span>{n}</span><span style="color:{c}">{v}%</span></div><div style="background:#27272a;height:8px;border-radius:99px;overflow:hidden"><div style="width:{v}%;height:100%;background:{c}"></div></div></div>""" for n,v,c in bars)
print(f"""<!doctype html><html><body style="margin:0;padding:24px;background:#09090b;color:#f4f4f5;font-family:system-ui,sans-serif"><h2 style="margin:0 0 6px">WASMCode Live Canvas</h2><p style="margin:0 0 18px;color:#a1a1aa;font-size:13px">Piped directly from Python inside WebAssembly via <code>wc-render</code></p>{rows}</body></html>""")
' | wc-render "Wasm Toolchain Dashboard"\n`;

const TERMINAL_KEYS: Array<{ label?: string; icon?: typeof ArrowUp; name: string; seq: string }> = [
  { label: "esc", name: "Escape", seq: "\x1b" },
  { label: "tab", name: "Tab", seq: "\t" },
  { label: "^C", name: "Control C", seq: "\x03" },
  { label: "^D", name: "Control D", seq: "\x04" },
  { icon: ArrowUp, name: "Up", seq: "\x1b[A" },
  { icon: ArrowDown, name: "Down", seq: "\x1b[B" },
  { icon: ArrowLeft, name: "Left", seq: "\x1b[D" },
  { icon: ArrowRight, name: "Right", seq: "\x1b[C" },
  { label: "|", name: "Pipe", seq: "|" },
  { label: "/", name: "Slash", seq: "/" },
  { label: "-", name: "Dash", seq: "-" },
  { label: "~", name: "Tilde", seq: "~" },
];

export function WorkspacePane({
  width,
  sandbox,
  telemetry,
  bootNonce,
  activeTab,
  selectedFile,
  fileRevision,
  changes,
  snapshots,
  canvasArtifacts,
  activeCanvasId,
  previewMode,
  previewUrlOverride,
  hostCommandLogs,
  frozenVm,
  repoName,
  hasLocalHandle,
  logs,
  proxyLogs,
  terminalPalette,
  onRegisterTerminalSender,
  onTerminalReady,
  onTabChange,
  onPreviewModeChange,
  onSelectCanvasId,
  onRestoreSnapshot,
  onFreezeVm,
  onResumeVm,
  onDownloadFrozenVm,
  onExportCapsule,
  onImportCapsuleFile,
  onCloseDrawer,
  onOpenFile,
  onSaveFile,
  onRevertFile,
  onApplyToLocalFolder,
  onDownloadTarGz,
}: WorkspacePaneProps) {
  const [editorText, setEditorText] = useState("");
  const [dirty, setDirty] = useState(false);

  const [previewUrl, setPreviewUrl] = useState("http://localhost:8000/");
  const [previewHtml, setPreviewHtml] = useState<string | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [detectedPorts, setDetectedPorts] = useState<number[]>([]);
  const [scanningPorts, setScanningPorts] = useState(false);
  const [freezing, setFreezing] = useState(false);

  const sendToTermRef = useRef<((cmd: string) => void) | null>(null);
  const bindTermSend = useCallback(
    (fn: (cmd: string) => void) => {
      sendToTermRef.current = fn;
      onRegisterTerminalSender?.(fn);
    },
    [onRegisterTerminalSender]
  );

  useEffect(() => {
    if (!selectedFile) {
      setEditorText("");
      setDirty(false);
      return;
    }
    const text = sandbox.readWorkspaceFile(selectedFile);
    if (text !== null) {
      setEditorText(text);
      setDirty(false);
    }
  }, [sandbox, selectedFile, fileRevision]);

  const loadPreview = useCallback(
    async (targetUrl?: string) => {
      if (telemetry.status !== "ready") return;
      const urlToFetch = targetUrl || previewUrl;
      setPreviewLoading(true);
      setPreviewError(null);
      try {
        const resp = await sandbox.fetchGuest(urlToFetch);
        const body = await resp.text();
        if (!resp.ok) {
          setPreviewError(`HTTP ${resp.status} ${resp.statusText}`);
        }
        setPreviewHtml(body);
      } catch (err) {
        setPreviewHtml(null);
        setPreviewError(
          err instanceof Error
            ? `${err.message} — Start a server inside Linux (e.g. sh /workspace/web/serve.sh) or click Scan Ports.`
            : String(err)
        );
      } finally {
        setPreviewLoading(false);
      }
    },
    [previewUrl, sandbox, telemetry.status]
  );

  const scanPorts = useCallback(async () => {
    if (telemetry.status !== "ready") return;
    setScanningPorts(true);
    try {
      const ports = await sandbox.scanListeningPorts();
      setDetectedPorts(ports);
    } finally {
      setScanningPorts(false);
    }
  }, [sandbox, telemetry.status]);

  // Respond to guest `t3-preview <url>` host command
  useEffect(() => {
    if (!previewUrlOverride) return;
    setPreviewUrl(previewUrlOverride);
    if (telemetry.status === "ready") {
      void loadPreview(previewUrlOverride);
    }
  }, [previewUrlOverride, telemetry.status, loadPreview]);

  // Auto-scan guest TCP ports whenever user opens Preview tab in HTTP mode
  useEffect(() => {
    if (activeTab === "preview" && previewMode === "http" && telemetry.status === "ready") {
      void scanPorts();
    }
  }, [activeTab, previewMode, telemetry.status, scanPorts]);

  const activeArtifact =
    canvasArtifacts.find((a) => a.id === activeCanvasId) ?? canvasArtifacts[0] ?? null;

  const handleDownloadCanvas = () => {
    if (!activeArtifact) return;
    const blob = new Blob([activeArtifact.html], { type: "text/html;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${activeArtifact.title.replace(/[^a-z0-9._-]+/gi, "-").toLowerCase() || "canvas"}.html`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleOpenCanvasNewTab = () => {
    if (!activeArtifact) return;
    const blob = new Blob([activeArtifact.html], { type: "text/html;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    window.open(url, "_blank", "noopener,noreferrer");
  };

  return (
    <aside className="t3-drawer" style={{ width }}>
      <div className="drawer-header">
        <div className="drawer-tabs">
          <button
            className={`drawer-tab ${activeTab === "changes" ? "active" : ""}`}
            onClick={() => onTabChange("changes")}
          >
            <GitBranch size={13} />
            <span>Diff</span>
            {changes.length > 0 && <span className="tab-count">{changes.length}</span>}
          </button>

          <button
            className={`drawer-tab ${activeTab === "terminal" ? "active" : ""}`}
            onClick={() => onTabChange("terminal")}
          >
            <TermIcon size={13} />
            <span>Terminal</span>
          </button>

          <button
            className={`drawer-tab ${activeTab === "editor" ? "active" : ""}`}
            onClick={() => onTabChange("editor")}
          >
            <FileCode2 size={13} />
            <span>{selectedFile ? selectedFile.split("/").pop() : "Editor"}</span>
            {dirty && <span style={{ color: "var(--amber)" }}>●</span>}
          </button>

          <button
            className={`drawer-tab ${activeTab === "preview" ? "active" : ""}`}
            onClick={() => {
              onTabChange("preview");
              if (previewMode === "http" && previewHtml === null && telemetry.status === "ready") {
                void loadPreview();
              }
            }}
          >
            {previewMode === "canvas" ? <Sparkles size={13} /> : <Globe size={13} />}
            <span>{previewMode === "canvas" ? "Canvas" : "Preview"}</span>
            {canvasArtifacts.length > 0 && <span className="tab-count">{canvasArtifacts.length}</span>}
          </button>

          <button
            className={`drawer-tab ${activeTab === "inspector" ? "active" : ""}`}
            onClick={() => onTabChange("inspector")}
          >
            <Activity size={13} />
            <span>VM</span>
          </button>
        </div>

        <button className="btn-icon" onClick={onCloseDrawer} title="Close panel">
          <X size={14} />
        </button>
      </div>

      <div className="drawer-body">
        {/* Keep Terminal mounted so the live bash PTY survives switching tabs */}
        <div
          style={{
            display: activeTab === "terminal" ? "flex" : "none",
            flexDirection: "column",
            flex: 1,
            minHeight: 0,
          }}
        >
          <div className="terminal-toolbar">
            <span>bash · /workspace</span>
            <div style={{ display: "flex", gap: 4 }}>
              <button
                className="btn btn-ghost btn-xs"
                onClick={() => sendToTermRef.current?.("claude\n")}
                disabled={telemetry.status !== "ready"}
              >
                claude
              </button>
              <button
                className="btn btn-ghost btn-xs"
                onClick={() => sendToTermRef.current?.("codex\n")}
                disabled={telemetry.status !== "ready"}
              >
                codex
              </button>
              <button
                className="btn btn-ghost btn-xs"
                onClick={() => sendToTermRef.current?.("wc-help\n")}
                disabled={telemetry.status !== "ready"}
                title="Show guest -> browser Wasm bridge commands"
              >
                wc-help
              </button>
              <button
                className="btn btn-ghost btn-xs"
                onClick={() => sendToTermRef.current?.("clear\n")}
                disabled={telemetry.status !== "ready"}
              >
                clear
              </button>
            </div>
          </div>
          <TerminalView
            sandbox={sandbox}
            kernelStatus={telemetry.status}
            bootNonce={bootNonce}
            visible={activeTab === "terminal"}
            palette={terminalPalette}
            onExposeSend={bindTermSend}
            onReady={onTerminalReady}
          />
          {/* Keys a phone keyboard lacks. Shown only in the phone layout. */}
          <div className="terminal-keys" role="toolbar" aria-label="Terminal keys">
            {TERMINAL_KEYS.map((k) => (
              <button
                key={k.name}
                className="terminal-key"
                aria-label={k.name}
                disabled={telemetry.status !== "ready"}
                // Keep focus in the terminal so the on-screen keyboard stays open.
                onPointerDown={(e) => e.preventDefault()}
                onClick={() => sendToTermRef.current?.(k.seq)}
              >
                {k.icon ? <k.icon size={15} /> : k.label}
              </button>
            ))}
          </div>
        </div>

        {activeTab === "changes" && (
          <ChangesView
            changes={changes}
            repoName={repoName}
            hasLocalHandle={hasLocalHandle}
            isKernelReady={telemetry.status === "ready"}
            onOpenFile={onOpenFile}
            onRevertFile={onRevertFile}
            onApplyToLocalFolder={onApplyToLocalFolder}
            onDownloadTarGz={onDownloadTarGz}
          />
        )}

        {activeTab === "editor" && (
          <>
            <div className="editor-bar">
              <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                {selectedFile || "Select a file from /workspace"}
              </span>
              {selectedFile && (
                <button
                  className={`btn btn-xs ${dirty ? "btn-primary" : ""}`}
                  disabled={!dirty}
                  onClick={() => {
                    onSaveFile(selectedFile, editorText);
                    setDirty(false);
                  }}
                >
                  <Save size={12} /> Save
                </button>
              )}
            </div>
            {selectedFile ? (
              <textarea
                className="editor-textarea"
                value={editorText}
                spellCheck={false}
                onChange={(e) => {
                  setEditorText(e.target.value);
                  setDirty(true);
                }}
                onKeyDown={(e) => {
                  if ((e.metaKey || e.ctrlKey) && e.key === "s") {
                    e.preventDefault();
                    onSaveFile(selectedFile, editorText);
                    setDirty(false);
                  }
                }}
              />
            ) : (
              <div style={{ padding: 20, color: "var(--text-dim)" }}>
                Select a file in the sidebar to edit it live inside `/workspace`.
              </div>
            )}
          </>
        )}

        {activeTab === "preview" && (
          <>
            <div className="preview-mode-bar">
              <div style={{ display: "inline-flex", gap: 4 }}>
                <button
                  className={`btn btn-xs ${previewMode === "http" ? "btn-primary" : "btn-ghost"}`}
                  onClick={() => onPreviewModeChange("http")}
                >
                  <Globe size={11} /> Guest HTTP
                </button>
                <button
                  className={`btn btn-xs ${previewMode === "canvas" ? "btn-primary" : "btn-ghost"}`}
                  onClick={() => onPreviewModeChange("canvas")}
                >
                  <Sparkles size={11} /> Live Canvas
                  {canvasArtifacts.length > 0 && ` (${canvasArtifacts.length})`}
                </button>
              </div>

              {previewMode === "http" ? (
                <button
                  className="btn btn-ghost btn-xs"
                  onClick={() => void scanPorts()}
                  disabled={telemetry.status !== "ready" || scanningPorts}
                  title="Scan /proc/net/tcp for listening dev servers inside Linux"
                >
                  <Radio size={11} className={scanningPorts ? "spin" : ""} />
                  <span>{scanningPorts ? "Scanning…" : "Scan Ports"}</span>
                </button>
              ) : (
                activeArtifact && (
                  <div style={{ display: "inline-flex", gap: 4 }}>
                    <button
                      className="btn btn-ghost btn-xs"
                      onClick={handleDownloadCanvas}
                      title="Download rendered HTML"
                    >
                      <Download size={11} />
                    </button>
                    <button
                      className="btn btn-ghost btn-xs"
                      onClick={handleOpenCanvasNewTab}
                      title="Open in new browser tab"
                    >
                      <ExternalLink size={11} />
                    </button>
                  </div>
                )
              )}
            </div>

            {previewMode === "http" ? (
              <>
                <div className="preview-bar">
                  <input
                    className="preview-url"
                    value={previewUrl}
                    onChange={(e) => setPreviewUrl(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") void loadPreview();
                    }}
                  />
                  <button
                    className="btn btn-xs"
                    onClick={() => void loadPreview()}
                    disabled={telemetry.status !== "ready" || previewLoading}
                  >
                    <RefreshCw size={12} className={previewLoading ? "spin" : ""} />{" "}
                    {previewLoading ? "…" : "Reload"}
                  </button>
                </div>

                {detectedPorts.length > 0 && (
                  <div className="port-chip-bar">
                    <span style={{ fontSize: 10.5, color: "var(--text-dim)" }}>Listening:</span>
                    {detectedPorts.map((port) => {
                      const url = `http://localhost:${port}/`;
                      return (
                        <button
                          key={port}
                          className={`mini-pill ${previewUrl === url ? "active-pill" : ""}`}
                          onClick={() => {
                            setPreviewUrl(url);
                            void loadPreview(url);
                          }}
                        >
                          :{port}
                        </button>
                      );
                    })}
                  </div>
                )}

                {previewError ? (
                  <div style={{ padding: 18, color: "var(--text-muted)", fontSize: 12.5 }}>
                    <div style={{ color: "var(--amber)", marginBottom: 8, fontWeight: 600 }}>
                      Unable to connect over AF_VSOCK
                    </div>
                    <div style={{ fontFamily: "var(--font-mono)", fontSize: 11.5 }}>{previewError}</div>
                  </div>
                ) : previewHtml !== null ? (
                  <iframe
                    title="Guest HTTP Preview"
                    className="preview-frame"
                    sandbox="allow-scripts"
                    srcDoc={previewHtml}
                  />
                ) : (
                  <div style={{ padding: 18, color: "var(--text-dim)", fontSize: 12.5, lineHeight: 1.6 }}>
                    Run <code>sh /workspace/web/serve.sh</code> (or any dev server) inside Linux, or invoke{" "}
                    <code>wc-preview 8000</code> directly from bash to stream it over <code>AF_VSOCK</code>.
                  </div>
                )}
              </>
            ) : (
              <>
                {canvasArtifacts.length > 0 && activeArtifact ? (
                  <>
                    <div className="preview-bar">
                      <select
                        className="composer-select"
                        style={{ flex: 1, maxWidth: "100%" }}
                        value={activeArtifact.id}
                        onChange={(e) => onSelectCanvasId(e.target.value)}
                      >
                        {canvasArtifacts.map((a) => (
                          <option key={a.id} value={a.id}>
                            {a.title} · {new Date(a.createdAt).toLocaleTimeString()} ({a.source})
                          </option>
                        ))}
                      </select>
                    </div>
                    <iframe
                      title={activeArtifact.title}
                      className="preview-frame"
                      sandbox="allow-scripts"
                      srcDoc={activeArtifact.html}
                    />
                  </>
                ) : (
                  <div style={{ padding: 20, color: "var(--text-dim)", fontSize: 12.5, lineHeight: 1.65 }}>
                    <div style={{ fontWeight: 600, color: "var(--text)", marginBottom: 6 }}>
                      Live Wasm → Browser Canvas
                    </div>
                    Pipe HTML or SVG from any Linux command, Python script, or agent directly into{" "}
                    <code>wc-render &quot;Title&quot;</code>, or click <strong>Render</strong> on any HTML/SVG
                    code block in chat.
                    <div style={{ marginTop: 14 }}>
                      <button
                        className="btn btn-primary btn-xs"
                        disabled={telemetry.status !== "ready"}
                        onClick={() => {
                          onTabChange("terminal");
                          window.setTimeout(() => {
                            sendToTermRef.current?.(DEMO_CANVAS_CMD);
                          }, 80);
                        }}
                      >
                        <Sparkles size={12} /> Try Live Python → wc-render Demo
                      </button>
                    </div>
                  </div>
                )}
              </>
            )}
          </>
        )}

        {activeTab === "inspector" && (
          <div className="inspector-scroll">
            {/* Wasm-Only Superpowers Control Card */}
            <div className="stat-card" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
                <span className="stat-label" style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
                  <Zap size={11} color="var(--amber)" /> WASM SUPERPOWERS
                </span>
                {frozenVm && (
                  <span className="t3-env-tag" style={{ color: "var(--blue)" }}>
                    RAM Frozen ({(frozenVm.byteLength / (1024 * 1024)).toFixed(0)} MiB)
                  </span>
                )}
              </div>

              <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                {telemetry.status === "ready" ? (
                  <button
                    className="btn btn-xs"
                    disabled={freezing}
                    onClick={async () => {
                      setFreezing(true);
                      try {
                        await onFreezeVm();
                      } finally {
                        setFreezing(false);
                      }
                    }}
                    title="Freeze entire live Linux kernel, RAM & processes into a Wasm KernelSnapshot"
                  >
                    <Snowflake size={11} color="var(--blue)" />
                    <span>{freezing ? "Freezing RAM…" : "Freeze Live RAM"}</span>
                  </button>
                ) : frozenVm ? (
                  <button
                    className="btn btn-primary btn-xs"
                    disabled={freezing}
                    onClick={async () => {
                      setFreezing(true);
                      try {
                        await onResumeVm();
                      } finally {
                        setFreezing(false);
                      }
                    }}
                    title="Wake the frozen Linux kernel directly from RAM (~150ms, no cold boot)"
                  >
                    <Zap size={11} />
                    <span>{freezing ? "Resuming…" : "Instant Resume RAM"}</span>
                  </button>
                ) : null}

                {frozenVm && (
                  <button
                    className="btn btn-xs"
                    onClick={onDownloadFrozenVm}
                    title="Export frozen Linux RAM + CPU state as .kwvm binary"
                  >
                    <Download size={11} /> .kwvm
                  </button>
                )}

                <button
                  className="btn btn-xs"
                  onClick={onExportCapsule}
                  title="Download portable .wbox.json capsule (files + baseline + threads + snapshots)"
                >
                  <Package size={11} /> Export .wbox
                </button>

                <label className="btn btn-xs" style={{ cursor: "pointer" }} title="Import a .wbox.json capsule">
                  <Upload size={11} /> Import .wbox
                  <input
                    type="file"
                    accept=".json,.wbox.json,.kbox.json,.t3box.json"
                    style={{ display: "none" }}
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      if (f) onImportCapsuleFile(f);
                      e.target.value = "";
                    }}
                  />
                </label>
              </div>
            </div>

            <div className="stat-grid">
              <div className="stat-card">
                <div className="stat-label">BOOT / CORES</div>
                <div className="stat-value">
                  {telemetry.bootMs !== null ? `${telemetry.bootMs}ms` : "—"} · {telemetry.cpus}c
                </div>
              </div>
              <div className="stat-card">
                <div className="stat-label">GUEST MEMORY</div>
                <div className="stat-value">{telemetry.memoryMiB} MiB</div>
              </div>
              <div className="stat-card">
                <div className="stat-label">JIT BLOCKS</div>
                <div className="stat-value" style={{ fontSize: 13 }}>
                  {telemetry.jitCompiled.toLocaleString()}
                </div>
              </div>
              <div className="stat-card">
                <div className="stat-label">AF_VSOCK BRIDGE</div>
                <div className="stat-value" style={{ fontSize: 12.5 }}>
                  {telemetry.apiBridgeReady ? ":4100 active" : "Offline"}
                </div>
              </div>
            </div>

            {/* Time-Travel Workspace Snapshots Timeline */}
            <div className="stat-card" style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
                <span className="stat-label" style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
                  <History size={11} /> TIME-TRAVEL CHECKPOINTS ({snapshots.length})
                </span>
              </div>
              <div style={{ display: "flex", flexDirection: "column", gap: 4, maxHeight: 150, overflowY: "auto" }}>
                {[...snapshots].reverse().map((snap) => (
                  <div
                    key={snap.id}
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 8,
                      fontSize: 11.5,
                      padding: "4px 6px",
                      borderRadius: 6,
                      background: "var(--bg-elevated)",
                    }}
                  >
                    <div style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      <span style={{ color: "var(--text-secondary)" }}>{snap.label}</span>
                      <span style={{ color: "var(--text-dim)", marginLeft: 6, fontSize: 10.5 }}>
                        {countSnapshotEntries(snap)}f · {new Date(snap.createdAt).toLocaleTimeString()}
                      </span>
                    </div>
                    <button
                      className="btn btn-ghost btn-xs"
                      onClick={() => onRestoreSnapshot(snap)}
                      title={`Rewind /workspace to "${snap.label}"`}
                    >
                      <Undo2 size={10} /> Rewind
                    </button>
                  </div>
                ))}
              </div>
            </div>

            {/* Guest -> Browser Host Commands Log */}
            <div>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 6 }}>
                <span className="stat-label">GUEST → BROWSER BRIDGE ({hostCommandLogs.length})</span>
                <button
                  className="btn btn-ghost btn-xs"
                  disabled={telemetry.status !== "ready"}
                  onClick={() => {
                    onTabChange("terminal");
                    window.setTimeout(() => sendToTermRef.current?.("wc-help\n"), 80);
                  }}
                >
                  Run wc-help
                </button>
              </div>
              <div className="console-log" style={{ maxHeight: 120 }}>
                {hostCommandLogs.length === 0
                  ? "Available inside Linux: wc-render, wc-open, wc-preview, wc-toast, wc-clip, wc-snapshot, wc-theme"
                  : hostCommandLogs
                      .map(
                        (h) =>
                          `[${new Date(h.timestamp).toLocaleTimeString()}] ${h.command} ${h.args.join(" ")}`
                      )
                      .join("\n")}
              </div>
            </div>

            <div>
              <div className="stat-label" style={{ marginBottom: 6 }}>
                AF_VSOCK BRIDGE TRAFFIC ({proxyLogs.length})
              </div>
              <div className="console-log" style={{ maxHeight: 120 }}>
                {proxyLogs.length === 0
                  ? "No host-proxied API calls yet (OAuth mode talks directly over Wisp TLS)."
                  : proxyLogs
                      .map(
                        (p) =>
                          `[${new Date(p.timestamp).toLocaleTimeString()}] ${p.target.toUpperCase()} ${p.method} ${p.path} -> ${p.status} (${p.durationMs}ms)`
                      )
                      .join("\n")}
              </div>
            </div>

            <div>
              <div className="stat-label" style={{ marginBottom: 6 }}>
                KERNEL LOGS ({logs.length})
              </div>
              <div className="console-log">{logs.join("\n") || "Waiting for kernel output..."}</div>
            </div>
          </div>
        )}
      </div>
    </aside>
  );
}
