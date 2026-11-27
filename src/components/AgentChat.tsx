import { useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  ArrowUp,
  Camera,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  FileCode2,
  GitBranch,
  GitFork,
  Globe,
  KeyRound,
  Loader2,
  PanelLeftOpen,
  Pencil,
  RefreshCw,
  RotateCcw,
  RotateCw,
  Shield,
  ShieldCheck,
  Square,
  Terminal,
  Undo2,
  X,
  Zap,
} from "lucide-react";
import type { ApprovalDecision } from "../agent/agentLoop";
import { BUILT_IN_DRIVERS, type DriverKind, type ThreadRecord } from "../controlPlane/contracts";
import { resolveAnthropicCredential, resolveOpenAiBridgeCredential } from "../controlPlane/credentials";
import type { CliAuthStatus, DriverModelCatalog } from "../controlPlane/modelDiscovery";
import type {
  AgentSettings,
  FrozenVmInfo,
  KernelTelemetry,
  PermissionMode,
  ToolCallItem,
  WorkspaceFileChange,
  WorkspaceSnapshot,
} from "../types";
import { MarkdownRenderer } from "./MarkdownRenderer";
import type { WorkbenchTab } from "./WorkspacePane";

interface AgentChatProps {
  thread: ThreadRecord;
  isRunning: boolean;
  telemetry: KernelTelemetry;
  settings: AgentSettings;
  modelCatalog: DriverModelCatalog;
  authStatus: CliAuthStatus;
  workspaceFiles: string[];
  /** True when /workspace holds the demo project, which the starter tasks are written for. */
  demoProject: boolean;
  onLoadDemoProject: () => void;
  frozenVm: FrozenVmInfo | null;
  pendingApprovalId: string | null;
  sidebarOpen: boolean;
  drawerOpen: boolean;
  activeDrawerTab: WorkbenchTab;
  changes: WorkspaceFileChange[];
  snapshots: WorkspaceSnapshot[];
  repoName: string | null;
  onOpenSidebar: () => void;
  onToggleDrawerTab: (tab: WorkbenchTab) => void;
  onChangeDriver: (driver: DriverKind) => void;
  onChangeModel: (model: string) => void;
  onRefreshModels: () => void;
  onRenameThread: (title: string) => void;
  onForkThread: () => void;
  onRunInTerminal: (cmd: string) => void;
  onRenderHtml: (html: string, title: string) => void;
  onResumeFrozenVm: () => void;
  onPermissionChange: (mode: PermissionMode) => void;
  onCreateSnapshot: () => void;
  onRestoreSnapshot: (snap: WorkspaceSnapshot) => void;
  onResetSandbox: () => void;
  onSend: (prompt: string) => void;
  onStop: () => void;
  onApprovalDecision: (toolId: string, decision: ApprovalDecision) => void;
  onOpenFile: (path: string) => void;
  onOpenSettings: () => void;
}

const STARTER_PROMPTS = [
  {
    title: "Fix Python test failure",
    desc: "Run unittest in Alpine Dev, patch src/log_analyzer.py, and review the git diff.",
    prompt:
      "Run the Python test suite, find the bug in src/log_analyzer.py, fix it, and verify tests pass.",
  },
  {
    title: "Render live HTML/SVG via wc-render",
    desc: "Wasm-only superpower: generate a visual dashboard in Python and pipe straight to browser Canvas.",
    prompt:
      "Write a quick Python script that inspects /workspace stats and pipes a crisp dark-themed SVG/HTML dashboard into `wc-render \"Workspace Overview\"`.",
  },
  {
    title: "Compile & benchmark C with GCC 15",
    desc: "Write a C program, compile it natively to aarch64 with gcc -O3, and run it in Wasm Linux.",
    prompt:
      "Create a small prime-sieve benchmark in C, compile it with `gcc -O3`, run it, and report timings.",
  },
  {
    title: "Serve web preview on :8000",
    desc: "Boot a local HTTP server inside Linux and stream it over AF_VSOCK via `wc-preview`.",
    prompt:
      "Start an HTTP server on port 8000 serving /workspace/web and run `wc-preview 8000` so I can inspect it live.",
  },
];

const SLASH_COMMANDS = [
  { cmd: "/diff", desc: "Open Changes tab & summarize git diff" },
  { cmd: "/snapshot", desc: "Save workspace checkpoint to IndexedDB" },
  { cmd: "/rewind", desc: "Restore latest workspace checkpoint" },
  { cmd: "/freeze", desc: "Freeze live Linux RAM for instant wake" },
  { cmd: "/capsule", desc: "Export portable .wbox.json sandbox capsule" },
  { cmd: "/sysinfo", desc: "Print live kernel, CPU & toolchain info" },
  { cmd: "/clear", desc: "Clear current thread messages" },
  { cmd: "/reset", desc: "Reset workspace & reboot Linux VM" },
];

function ToolActivityRow({
  tool,
  isPending,
  onApprovalDecision,
  onOpenFile,
}: {
  tool: ToolCallItem;
  isPending: boolean;
  onApprovalDecision: (toolId: string, decision: ApprovalDecision) => void;
  onOpenFile: (path: string) => void;
}) {
  const [expanded, setExpanded] = useState(
    tool.name === "Edit" || tool.name === "Write" || isPending
  );

  useEffect(() => {
    if (isPending) setExpanded(true);
  }, [isPending]);

  const statusNode = () => {
    switch (tool.status) {
      case "running":
        return (
          <span style={{ display: "inline-flex", alignItems: "center", gap: 4, color: "var(--amber)" }}>
            <Loader2 size={11} className="spin" />
            running
          </span>
        );
      case "pending_approval":
        return <span style={{ color: "var(--amber)" }}>approval</span>;
      case "done":
        return (
          <span style={{ color: "var(--text-dim)" }}>
            {tool.durationMs !== undefined ? `${tool.durationMs}ms` : "done"}
          </span>
        );
      case "denied":
        return <span style={{ color: "var(--amber)" }}>denied</span>;
      case "error":
        return (
          <span style={{ color: "var(--red)" }}>
            {tool.exitCode !== undefined && tool.exitCode !== null ? `exit ${tool.exitCode}` : "error"}
          </span>
        );
    }
  };

  return (
    <div className={`tool-row-card ${tool.status}`}>
      <div className="tool-row-head" onClick={() => setExpanded((v) => !v)}>
        <div className="tool-row-left">
          {expanded ? <ChevronDown size={13} color="var(--text-dim)" /> : <ChevronRight size={13} color="var(--text-dim)" />}
          <span className="tool-verb">{tool.name}</span>
          <span className="tool-arg">{tool.summary}</span>
        </div>
        <div className="tool-row-right">
          {tool.filePath && tool.filePath.startsWith("/workspace") && (
            <button
              className="btn btn-ghost btn-xs"
              style={{ padding: "1px 6px" }}
              onClick={(e) => {
                e.stopPropagation();
                onOpenFile(tool.filePath!);
              }}
            >
              open
            </button>
          )}
          {statusNode()}
        </div>
      </div>

      {expanded && (
        <div className="tool-detail">
          {tool.name === "Bash" && typeof tool.input.command === "string" && (
            <div className="tool-cmd-line">{tool.input.command}</div>
          )}

          {tool.diff && tool.diff.length > 0 && (
            <div className="diff-block">
              {tool.diff.map((line, idx) => (
                <div key={idx} className={`diff-line ${line.kind}`}>
                  {line.kind === "add" ? "+ " : line.kind === "del" ? "- " : "  "}
                  {line.text}
                </div>
              ))}
            </div>
          )}

          {tool.stdout && !tool.diff && <pre className="tool-out">{tool.stdout.slice(0, 6000)}</pre>}
          {tool.stderr && <pre className="tool-err">{tool.stderr.slice(0, 3000)}</pre>}
          {!tool.stdout && !tool.stderr && !tool.diff && tool.status === "done" && (
            <div style={{ color: "var(--text-dim)" }}>(no output)</div>
          )}
        </div>
      )}

      {isPending && (
        <div className="approval-strip">
          <span>Allow agent to run {tool.name} inside Linux?</span>
          <div style={{ display: "flex", gap: 6 }}>
            <button
              className="btn btn-success btn-xs"
              onClick={() => onApprovalDecision(tool.id, "allow")}
            >
              <Check size={11} /> Allow
            </button>
            <button
              className="btn btn-xs"
              onClick={() => onApprovalDecision(tool.id, "allow_session")}
            >
              Allow all
            </button>
            <button
              className="btn btn-danger btn-xs"
              onClick={() => onApprovalDecision(tool.id, "deny")}
            >
              <X size={11} /> Deny
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

export function AgentChat({
  thread,
  isRunning,
  telemetry,
  settings,
  modelCatalog,
  authStatus,
  workspaceFiles,
  demoProject,
  onLoadDemoProject,
  frozenVm,
  pendingApprovalId,
  sidebarOpen,
  drawerOpen,
  activeDrawerTab,
  changes,
  snapshots,
  repoName,
  onOpenSidebar,
  onToggleDrawerTab,
  onChangeDriver,
  onChangeModel,
  onRefreshModels,
  onRenameThread,
  onForkThread,
  onRunInTerminal,
  onRenderHtml,
  onResumeFrozenVm,
  onPermissionChange,
  onCreateSnapshot,
  onRestoreSnapshot,
  onResetSandbox,
  onSend,
  onStop,
  onApprovalDecision,
  onOpenFile,
  onOpenSettings,
}: AgentChatProps) {
  const [draft, setDraft] = useState("");
  const [slashIndex, setSlashIndex] = useState(0);
  const [mentionIndex, setMentionIndex] = useState(0);
  const [historyIdx, setHistoryIdx] = useState<number>(-1);
  const [copiedMsgId, setCopiedMsgId] = useState<string | null>(null);
  const [turnElapsedMs, setTurnElapsedMs] = useState(0);
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState(thread.title);
  const scrollRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  const userPrompts = useMemo(
    () => thread.messages.filter((m) => m.role === "user").map((m) => m.text),
    [thread.messages]
  );

  useEffect(() => {
    if (!isRunning) {
      setTurnElapsedMs(0);
      return;
    }
    const started = performance.now();
    const id = window.setInterval(() => {
      setTurnElapsedMs(performance.now() - started);
    }, 100);
    return () => window.clearInterval(id);
  }, [isRunning, thread.id]);

  useEffect(() => {
    setEditingTitle(false);
    setTitleDraft(thread.title);
    setHistoryIdx(-1);
  }, [thread.id, thread.title]);

  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [thread.id, thread.messages]);

  // Auto-grow composer textarea
  useEffect(() => {
    const ta = textareaRef.current;
    if (!ta) return;
    ta.style.height = "auto";
    ta.style.height = `${Math.min(180, Math.max(36, ta.scrollHeight))}px`;
  }, [draft]);

  const slashMatches =
    draft.startsWith("/") && !draft.includes(" ")
      ? SLASH_COMMANDS.filter((c) => c.cmd.startsWith(draft.toLowerCase()))
      : [];

  const mentionMatch = useMemo(() => {
    if (slashMatches.length > 0) return null;
    return draft.match(/(?:^|\s)@([a-zA-Z0-9._/-]*)$/);
  }, [draft, slashMatches.length]);

  const mentionMatches = useMemo(() => {
    if (!mentionMatch) return [];
    const q = mentionMatch[1].toLowerCase();
    return workspaceFiles
      .filter((f) => !q || f.toLowerCase().includes(q))
      .slice(0, 8);
  }, [mentionMatch, workspaceFiles]);

  useEffect(() => {
    setSlashIndex(0);
    setMentionIndex(0);
  }, [draft]);

  const applyMention = (relPath: string) => {
    if (!mentionMatch) return;
    const token = `@${mentionMatch[1]}`;
    const idx = draft.lastIndexOf(token);
    if (idx === -1) return;
    const next = `${draft.slice(0, idx)}@${relPath} `;
    setDraft(next);
    requestAnimationFrame(() => textareaRef.current?.focus());
  };

  const commitTitle = () => {
    const cleaned = titleDraft.trim();
    setEditingTitle(false);
    if (cleaned && cleaned !== thread.title) {
      onRenameThread(cleaned);
    } else {
      setTitleDraft(thread.title);
    }
  };

  const submit = (overrideText?: string) => {
    const text = (overrideText ?? draft).trim();
    if (!text || isRunning) return;
    setDraft("");
    onSend(text);
  };

  const ready = telemetry.status === "ready";
  const driverMeta = BUILT_IN_DRIVERS.find((d) => d.kind === thread.driver) ?? BUILT_IN_DRIVERS[2];
  const latestSnapshot = snapshots[snapshots.length - 1];

  const totalAdd = changes.reduce((s, c) => s + c.additions, 0);
  const totalDel = changes.reduce((s, c) => s + c.deletions, 0);

  const hasAnthropicKey = resolveAnthropicCredential(settings) !== null;
  const hasOpenAIKey = resolveOpenAiBridgeCredential(settings) !== null;

  const missingCliKey =
    (thread.driver === "claude-cli" && !hasAnthropicKey && !authStatus.claudeLoggedIn) ||
    (thread.driver === "codex-cli" && !hasOpenAIKey && !authStatus.codexLoggedIn);

  const modelListHasCurrent = modelCatalog.models.some((m) => m.id === thread.model);

  return (
    <main className="t3-main">
      {/* Minimal T3 Code Thread Header */}
      <header className="thread-header">
        <div className="thread-header-left">
          {!sidebarOpen && (
            <button className="btn-icon" onClick={onOpenSidebar} title="Show sidebar (⌘B)" aria-label="Show sidebar">
              <PanelLeftOpen size={15} />
            </button>
          )}
          {editingTitle ? (
            <input
              autoFocus
              value={titleDraft}
              onChange={(e) => setTitleDraft(e.target.value)}
              onBlur={commitTitle}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  commitTitle();
                } else if (e.key === "Escape") {
                  setEditingTitle(false);
                  setTitleDraft(thread.title);
                }
              }}
              style={{
                background: "var(--bg-surface)",
                border: "1px solid var(--border-focus)",
                borderRadius: 6,
                padding: "2px 8px",
                fontSize: 13,
                fontWeight: 600,
                color: "var(--text)",
                width: 220,
                maxWidth: "100%",
                minWidth: 0,
                outline: "none",
              }}
            />
          ) : (
            <button
              onClick={() => setEditingTitle(true)}
              title="Click to rename thread"
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 5,
                background: "transparent",
                border: "none",
                padding: "2px 4px",
                borderRadius: 6,
                cursor: "pointer",
                minWidth: 0,
              }}
            >
              <span className="thread-title-text">{thread.title}</span>
              <Pencil size={11} color="var(--text-dim)" style={{ flexShrink: 0, opacity: 0.7 }} />
            </button>
          )}
          <span className="header-meta-pill">{repoName ? repoName : "/workspace"}</span>
          {thread.externalSessionId && (
            <span className="header-meta-pill" title={`Session: ${thread.externalSessionId}`}>
              #{thread.externalSessionId.slice(0, 7)}
            </span>
          )}
        </div>

        <div className="thread-header-right">
          {changes.length > 0 && (
            <button
              className="diff-stat-btn"
              onClick={() => onToggleDrawerTab("changes")}
              title="Review inline diffs & export git patch"
            >
              <span style={{ color: "var(--green)" }}>+{totalAdd}</span>
              <span style={{ color: "var(--red)" }}>-{totalDel}</span>
            </button>
          )}

          <button
            className="btn-icon"
            onClick={onForkThread}
            title="Fork thread into an independent branch"
          >
            <GitFork size={14} />
          </button>

          <button
            className={`btn-icon drawer-toggle ${drawerOpen && activeDrawerTab === "changes" ? "active" : ""}`}
            onClick={() => onToggleDrawerTab("changes")}
            title="Changes & Git Diff"
          >
            <GitBranch size={14} />
            {changes.length > 0 && <span className="icon-badge">{changes.length}</span>}
          </button>

          <button
            className={`btn-icon drawer-toggle ${drawerOpen && activeDrawerTab === "terminal" ? "active" : ""}`}
            onClick={() => onToggleDrawerTab("terminal")}
            title="Terminal (⌘J)"
          >
            <Terminal size={14} />
          </button>

          <button
            className={`btn-icon drawer-toggle ${drawerOpen && activeDrawerTab === "editor" ? "active" : ""}`}
            onClick={() => onToggleDrawerTab("editor")}
            title="File Editor"
          >
            <FileCode2 size={14} />
          </button>

          <button
            className={`btn-icon drawer-toggle ${drawerOpen && activeDrawerTab === "preview" ? "active" : ""}`}
            onClick={() => onToggleDrawerTab("preview")}
            title="Web Preview (AF_VSOCK)"
          >
            <Globe size={14} />
          </button>

          <button
            className={`btn-icon drawer-toggle ${drawerOpen && activeDrawerTab === "inspector" ? "active" : ""}`}
            onClick={() => onToggleDrawerTab("inspector")}
            title="Sandbox & Control Plane"
          >
            <Activity size={14} />
          </button>
        </div>
      </header>

      {/* Spacious Centered Conversation Column */}
      <div className="thread-scroll" ref={scrollRef}>
        <div className="thread-column">
          {missingCliKey && (
            <div
              style={{
                padding: "10px 13px",
                borderRadius: 10,
                background: telemetry.networkEnabled ? "rgba(96, 165, 250, 0.08)" : "rgba(251, 191, 36, 0.08)",
                border: telemetry.networkEnabled
                  ? "1px solid rgba(96, 165, 250, 0.22)"
                  : "1px solid rgba(251, 191, 36, 0.25)",
                fontSize: 12.5,
                color: "var(--text-secondary)",
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 12,
              }}
            >
              {telemetry.networkEnabled ? (
                <span>
                  <strong style={{ color: "var(--text)" }}>{driverMeta.shortLabel}</strong> is ready for{" "}
                  <strong style={{ color: "var(--text)" }}>OAuth over Wisp</strong> — sign in once via{" "}
                  <code style={{ fontFamily: "var(--font-mono)", fontSize: 11.5 }}>
                    {thread.driver === "claude-cli" ? "claude auth login" : "codex login --device-auth"}
                  </code>{" "}
                  or add an API key.
                </span>
              ) : (
                <span>
                  <strong style={{ color: "var(--text)" }}>{driverMeta.shortLabel}</strong> needs an API key
                  or Wisp networking enabled for OAuth sign-in.
                </span>
              )}
              <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
                {telemetry.networkEnabled && (
                  <button
                    className="btn btn-primary btn-xs"
                    onClick={() =>
                      onRunInTerminal(
                        thread.driver === "claude-cli"
                          ? "claude auth login\n"
                          : "codex login --device-auth\n"
                      )
                    }
                  >
                    <Terminal size={11} /> Login
                  </button>
                )}
                <button className="btn btn-xs" onClick={onOpenSettings}>
                  <KeyRound size={11} /> Keys
                </button>
              </div>
            </div>
          )}

          {frozenVm && !ready && (
            <div
              style={{
                padding: "10px 13px",
                borderRadius: 10,
                background: "rgba(96, 165, 250, 0.1)",
                border: "1px solid rgba(96, 165, 250, 0.28)",
                fontSize: 12.5,
                color: "var(--text-secondary)",
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 12,
              }}
            >
              <span>
                <strong style={{ color: "var(--text)" }}>Linux RAM is frozen</strong> (
                {(frozenVm.byteLength / (1024 * 1024)).toFixed(0)} MiB · {frozenVm.cpus}c · paused at{" "}
                {new Date(frozenVm.frozenAt).toLocaleTimeString()}). Wake instantly with zero cold boot.
              </span>
              <button className="btn btn-primary btn-xs" onClick={onResumeFrozenVm}>
                <Zap size={11} /> Instant Resume
              </button>
            </div>
          )}

          {thread.messages.length === 0 ? (
            <div className="empty-state">
              <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                <span className="t3-logo" style={{ width: 28, height: 28, fontSize: 12 }}>
                  WC
                </span>
                <span className={`driver-pill ${thread.driver}`} style={{ fontSize: 11, padding: "2px 8px" }}>
                  {driverMeta.shortLabel}
                </span>
              </div>

              {demoProject ? (
                <>
                  <h1 className="empty-heading">Try the demo project</h1>
                  <p className="empty-sub">
                    /workspace holds a small Python repo with a failing test. Pick a task, or ask for something else.
                  </p>
                  <div className="starter-grid" style={{ gridTemplateColumns: "repeat(2, minmax(0, 1fr))" }}>
                    {STARTER_PROMPTS.map((item) => (
                      <button
                        key={item.title}
                        className="starter-card"
                        disabled={!ready}
                        onClick={() => submit(item.prompt)}
                      >
                        <span className="starter-card-title">{item.title}</span>
                        <span className="starter-card-desc">{item.desc}</span>
                      </button>
                    ))}
                  </div>
                </>
              ) : (
                <>
                  <h1 className="empty-heading">What should we build?</h1>
                  <p className="empty-sub">
                    {workspaceFiles.length === 0
                      ? "/workspace is empty. Open a folder or drop files from the sidebar, or ask for something from scratch."
                      : `${workspaceFiles.length} ${workspaceFiles.length === 1 ? "file" : "files"} in /workspace.`}
                  </p>
                  {workspaceFiles.length === 0 && (
                    <button className="btn btn-xs" disabled={isRunning} onClick={onLoadDemoProject}>
                      Load the demo project
                    </button>
                  )}
                </>
              )}
            </div>
          ) : (
            thread.messages.map((msg, msgIdx) => {
              if (msg.role === "user") {
                const linkedSnap = msg.snapshotId
                  ? snapshots.find((s) => s.id === msg.snapshotId)
                  : undefined;
                return (
                  <div key={msg.id} className="msg-user-wrap">
                    {linkedSnap && (
                      <div className="msg-user-actions">
                        <button
                          className="btn btn-ghost btn-xs"
                          onClick={() => onRestoreSnapshot(linkedSnap)}
                          title={`Rewind /workspace back to before this turn (${linkedSnap.label})`}
                        >
                          <Undo2 size={11} /> Rewind
                        </button>
                      </div>
                    )}
                    <div className="msg-user-bubble">{msg.text}</div>
                  </div>
                );
              }
              if (msg.role === "system") {
                return (
                  <div key={msg.id} className="msg-system-note">
                    {msg.text}
                  </div>
                );
              }
              const prevUserMsg = [...thread.messages.slice(0, msgIdx)]
                .reverse()
                .find((m) => m.role === "user");
              return (
                <div key={msg.id} className="msg-assistant-block">
                  <div className="msg-assistant-meta" style={{ justifyContent: "space-between" }}>
                    <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                      <span className={`driver-pill ${thread.driver}`}>
                        {msg.driverLabel || driverMeta.shortLabel}
                      </span>
                      {msg.isStreaming ? (
                        <span style={{ display: "inline-flex", alignItems: "center", gap: 4, color: "var(--text-muted)" }}>
                          <Loader2 size={11} className="spin" />
                          working…
                          <span className="turn-timer-pill">{(turnElapsedMs / 1000).toFixed(1)}s</span>
                        </span>
                      ) : msg.durationMs !== undefined ? (
                        <span className="turn-timer-pill">{(msg.durationMs / 1000).toFixed(1)}s</span>
                      ) : null}
                    </div>

                    {!msg.isStreaming && (
                      <div className="msg-assistant-actions">
                        {msg.text && (
                          <button
                            className="btn btn-ghost btn-xs"
                            style={{ padding: "1px 6px" }}
                            onClick={async () => {
                              await navigator.clipboard.writeText(msg.text).catch(() => {});
                              setCopiedMsgId(msg.id);
                              window.setTimeout(() => setCopiedMsgId(null), 1500);
                            }}
                            title="Copy response Markdown"
                          >
                            {copiedMsgId === msg.id ? (
                              <Check size={11} color="var(--green)" />
                            ) : (
                              <Copy size={11} />
                            )}
                            <span>{copiedMsgId === msg.id ? "Copied" : "Copy"}</span>
                          </button>
                        )}
                        {prevUserMsg && !isRunning && ready && (
                          <button
                            className="btn btn-ghost btn-xs"
                            style={{ padding: "1px 6px" }}
                            onClick={() => submit(prevUserMsg.text)}
                            title="Re-run this prompt"
                          >
                            <RotateCw size={10.5} />
                            <span>Retry</span>
                          </button>
                        )}
                      </div>
                    )}
                  </div>

                  {msg.toolCalls && msg.toolCalls.length > 0 && (
                    <div className="tool-timeline">
                      {msg.toolCalls.map((tc) => (
                        <ToolActivityRow
                          key={tc.id}
                          tool={tc}
                          isPending={pendingApprovalId === tc.id}
                          onApprovalDecision={onApprovalDecision}
                          onOpenFile={onOpenFile}
                        />
                      ))}
                    </div>
                  )}

                  {msg.text && (
                    <MarkdownRenderer
                      text={msg.text}
                      onRunInTerminal={onRunInTerminal}
                      onRenderHtml={onRenderHtml}
                    />
                  )}
                </div>
              );
            })
          )}
        </div>
      </div>

      {/* Signature T3 Code Floating Bottom Composer */}
      <div className="composer-dock">
        <div className="composer-shell">
          {slashMatches.length > 0 && (
            <div className="slash-menu">
              {slashMatches.map((item, idx) => (
                <button
                  key={item.cmd}
                  className={`slash-item ${idx === slashIndex ? "active" : ""}`}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    submit(item.cmd);
                  }}
                >
                  <span className="slash-cmd">{item.cmd}</span>
                  <span className="slash-desc">{item.desc}</span>
                </button>
              ))}
            </div>
          )}

          {mentionMatches.length > 0 && (
            <div className="slash-menu">
              {mentionMatches.map((relPath, idx) => (
                <button
                  key={relPath}
                  className={`slash-item ${idx === mentionIndex ? "active" : ""}`}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    applyMention(relPath);
                  }}
                >
                  <span className="slash-cmd" style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                    <FileCode2 size={12} color="var(--text-dim)" />
                    @{relPath}
                  </span>
                  <span className="slash-desc">/workspace/{relPath}</span>
                </button>
              ))}
            </div>
          )}

          <div className="composer-card">
            <textarea
              ref={textareaRef}
              className="composer-textarea"
              placeholder={
                ready
                  ? `Ask ${driverMeta.shortLabel} to read, edit, compile, or test… (/ commands · @ files)`
                  : "Booting Linux 7.3 WebAssembly kernel…"
              }
              value={draft}
              disabled={!ready}
              onChange={(e) => {
                setDraft(e.target.value);
                setHistoryIdx(-1);
              }}
              onKeyDown={(e) => {
                if (slashMatches.length > 0) {
                  if (e.key === "ArrowDown") {
                    e.preventDefault();
                    setSlashIndex((i) => (i + 1) % slashMatches.length);
                    return;
                  }
                  if (e.key === "ArrowUp") {
                    e.preventDefault();
                    setSlashIndex((i) => (i - 1 + slashMatches.length) % slashMatches.length);
                    return;
                  }
                  if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) {
                    e.preventDefault();
                    submit(slashMatches[slashIndex]?.cmd || draft);
                    return;
                  }
                }
                if (mentionMatches.length > 0) {
                  if (e.key === "ArrowDown") {
                    e.preventDefault();
                    setMentionIndex((i) => (i + 1) % mentionMatches.length);
                    return;
                  }
                  if (e.key === "ArrowUp") {
                    e.preventDefault();
                    setMentionIndex((i) => (i - 1 + mentionMatches.length) % mentionMatches.length);
                    return;
                  }
                  if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) {
                    e.preventDefault();
                    applyMention(mentionMatches[mentionIndex] || mentionMatches[0]);
                    return;
                  }
                }
                if (
                  e.key === "ArrowUp" &&
                  userPrompts.length > 0 &&
                  (draft === "" || historyIdx >= 0) &&
                  e.currentTarget.selectionStart === 0
                ) {
                  e.preventDefault();
                  const nextIdx =
                    historyIdx === -1 ? userPrompts.length - 1 : Math.max(0, historyIdx - 1);
                  setHistoryIdx(nextIdx);
                  setDraft(userPrompts[nextIdx]);
                  return;
                }
                if (e.key === "ArrowDown" && historyIdx >= 0) {
                  e.preventDefault();
                  if (historyIdx >= userPrompts.length - 1) {
                    setHistoryIdx(-1);
                    setDraft("");
                  } else {
                    const nextIdx = historyIdx + 1;
                    setHistoryIdx(nextIdx);
                    setDraft(userPrompts[nextIdx]);
                  }
                  return;
                }
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  setHistoryIdx(-1);
                  submit();
                }
              }}
              rows={1}
            />

            <div className="composer-bar">
              <div className="composer-controls">
                <select
                  className="composer-select"
                  value={thread.driver}
                  disabled={isRunning}
                  onChange={(e) => onChangeDriver(e.target.value as DriverKind)}
                  title="Agent Driver"
                >
                  {BUILT_IN_DRIVERS.map((d) => (
                    <option key={d.kind} value={d.kind}>
                      {d.shortLabel}
                    </option>
                  ))}
                </select>

                <div style={{ display: "inline-flex", alignItems: "center", gap: 3 }}>
                  <select
                    className="composer-select"
                    value={thread.model}
                    disabled={isRunning}
                    onChange={(e) => onChangeModel(e.target.value)}
                    title={`Model (${modelCatalog.source})`}
                    style={{ maxWidth: 210 }}
                  >
                    {!modelListHasCurrent && (
                      <option value={thread.model}>{thread.model}</option>
                    )}
                    {modelCatalog.models.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.label}
                      </option>
                    ))}
                  </select>
                  <button
                    className="btn-icon"
                    style={{ width: 24, height: 24 }}
                    disabled={modelCatalog.loading}
                    onClick={onRefreshModels}
                    title={`Models: ${modelCatalog.source} — click to refresh live catalog`}
                  >
                    <RefreshCw size={11} className={modelCatalog.loading ? "spin" : ""} />
                  </button>
                </div>

                <button
                  className="btn btn-ghost btn-xs"
                  onClick={() => onPermissionChange(settings.permissionMode === "auto" ? "ask" : "auto")}
                  title="Toggle auto-accept vs interactive approval"
                >
                  {settings.permissionMode === "auto" ? (
                    <>
                      <ShieldCheck size={12} color="var(--green)" />
                      <span>Full access</span>
                    </>
                  ) : (
                    <>
                      <Shield size={12} color="var(--amber)" />
                      <span>Ask first</span>
                    </>
                  )}
                </button>

                <button
                  className="btn-icon"
                  style={{ width: 26, height: 26 }}
                  disabled={!ready}
                  onClick={onCreateSnapshot}
                  title="Save workspace snapshot"
                >
                  <Camera size={13} />
                </button>

                {latestSnapshot && (
                  <button
                    className="btn-icon"
                    style={{ width: 26, height: 26 }}
                    onClick={() => onRestoreSnapshot(latestSnapshot)}
                    title={`Rewind to "${latestSnapshot.label}"`}
                  >
                    <Undo2 size={13} />
                  </button>
                )}

                <button
                  className="btn-icon"
                  style={{ width: 26, height: 26 }}
                  disabled={telemetry.status === "booting"}
                  onClick={onResetSandbox}
                  title="Reset workspace & reboot VM"
                >
                  <RotateCcw size={12} />
                </button>
              </div>

              {isRunning ? (
                <button className="send-circle stop" onClick={onStop} title="Stop turn">
                  <Square size={12} fill="currentColor" />
                </button>
              ) : (
                <button
                  className="send-circle"
                  onClick={() => submit()}
                  disabled={!ready || !draft.trim()}
                  title="Send message (Enter)"
                >
                  <ArrowUp size={15} strokeWidth={2.5} />
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    </main>
  );
}
