import { useRef, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  Command,
  Database,
  FileCode2,
  FilePlus,
  Folder,
  FolderInput,
  FolderOpen,
  Moon,
  PanelLeftClose,
  Pin,
  Plus,
  Search,
  Settings,
  Sun,
  Trash2,
  Wifi,
  WifiOff,
} from "lucide-react";
import { BUILT_IN_DRIVERS, type DriverKind, type ThreadRecord } from "../controlPlane/contracts";
import { supportsDirectoryPicker } from "../sandbox/localFolder";
import type { FileChangeKind, FileNode, KernelTelemetry, PersistenceStatus } from "../types";

interface ThreadSidebarProps {
  width: number;
  threads: ThreadRecord[];
  activeThreadId: string;
  tree: FileNode[];
  selectedPath: string | null;
  telemetry: KernelTelemetry;
  persistenceStatus: PersistenceStatus;
  repoName: string | null;
  hasLocalHandle: boolean;
  changeMap: Record<string, FileChangeKind>;
  activeAppearance: "dark" | "light";
  onSelectThread: (id: string) => void;
  onCreateThread: (driver: DriverKind) => void;
  onTogglePinThread: (id: string) => void;
  onDeleteThread: (id: string) => void;
  onOpenCommandPalette: () => void;
  onToggleAppearance: () => void;
  onSelectFile: (path: string) => void;
  onCreateFile: (path: string) => void;
  onOpenLocalDirectory: () => void;
  onImportFiles: (files: FileList) => void;
  onToggleNetwork: () => void;
  onOpenSettings: () => void;
  onCollapseSidebar: () => void;
}

function relativeTime(ts: number): string {
  const diff = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diff < 60) return "now";
  if (diff < 3600) return `${Math.floor(diff / 60)}m`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h`;
  return `${Math.floor(diff / 86400)}d`;
}

export function ThreadSidebar({
  width,
  threads,
  activeThreadId,
  tree,
  selectedPath,
  telemetry,
  persistenceStatus,
  repoName,
  hasLocalHandle,
  changeMap,
  activeAppearance,
  onSelectThread,
  onCreateThread,
  onTogglePinThread,
  onDeleteThread,
  onOpenCommandPalette,
  onToggleAppearance,
  onSelectFile,
  onCreateFile,
  onOpenLocalDirectory,
  onImportFiles,
  onToggleNetwork,
  onOpenSettings,
  onCollapseSidebar,
}: ThreadSidebarProps) {
  const [query, setQuery] = useState("");
  const [showNewMenu, setShowNewMenu] = useState(false);
  const [filesOpen, setFilesOpen] = useState(true);
  const [collapsedDirs, setCollapsedDirs] = useState<Record<string, boolean>>({});
  const folderInputRef = useRef<HTMLInputElement>(null);
  const canPickDir = supportsDirectoryPicker();

  const filteredThreads = query.trim()
    ? threads.filter((t) => t.title.toLowerCase().includes(query.trim().toLowerCase()))
    : threads;

  const handleNewFile = (e: React.MouseEvent) => {
    e.stopPropagation();
    const raw = window.prompt("New file path inside /workspace:", "src/new_file.py");
    if (!raw || !raw.trim()) return;
    const clean = raw.trim().startsWith("/workspace/")
      ? raw.trim()
      : `/workspace/${raw.trim().replace(/^\/+/, "")}`;
    onCreateFile(clean);
  };

  const renderNodes = (nodes: FileNode[], depth = 0) =>
    nodes.map((node) => {
      if (node.kind === "dir") {
        const isClosed = Boolean(collapsedDirs[node.path]);
        return (
          <div key={node.path}>
            <button
              className="tree-row"
              style={{ paddingLeft: 8 + depth * 11 }}
              onClick={() =>
                setCollapsedDirs((prev) => ({ ...prev, [node.path]: !prev[node.path] }))
              }
            >
              {isClosed ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
              {isClosed ? <Folder size={12} /> : <FolderOpen size={12} />}
              <span className="tree-row-name">{node.name}</span>
            </button>
            {!isClosed && node.children && renderNodes(node.children, depth + 1)}
          </div>
        );
      }

      const active = selectedPath === node.path;
      const rel = node.path.replace(/^\/workspace\//, "");
      const status = changeMap[rel];

      return (
        <button
          key={node.path}
          className={`tree-row ${active ? "active" : ""}`}
          style={{ paddingLeft: 22 + depth * 11 }}
          onClick={() => onSelectFile(node.path)}
          title={node.path}
        >
          <FileCode2 size={12} />
          <span className="tree-row-name">{node.name}</span>
          {status === "added" && (
            <span className="tree-badge" style={{ color: "var(--green)", background: "var(--green-soft)" }}>
              A
            </span>
          )}
          {status === "modified" && <span className="tree-badge">M</span>}
        </button>
      );
    });

  return (
    <aside className="t3-sidebar" style={{ width }}>
      {/* Brand Header */}
      <div className="sidebar-header">
        <div className="t3-brand">
          <span className="t3-logo">WC</span>
          <span>WASMCode</span>
          <span className="t3-env-tag">wasm</span>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 2, position: "relative" }}>
          <button
            className="btn-icon"
            title="New thread"
            onClick={() => setShowNewMenu((v) => !v)}
          >
            <Plus size={15} />
          </button>
          <button
            className="btn-icon"
            title="Collapse sidebar (⌘B)"
            onClick={onCollapseSidebar}
          >
            <PanelLeftClose size={14} />
          </button>

          {showNewMenu && (
            <div className="popover-menu" onMouseLeave={() => setShowNewMenu(false)}>
              {BUILT_IN_DRIVERS.map((d) => (
                <button
                  key={d.kind}
                  className="popover-item"
                  onClick={() => {
                    setShowNewMenu(false);
                    onCreateThread(d.kind);
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", width: "100%" }}>
                    <span style={{ fontWeight: 600, fontSize: 12.5 }}>{d.shortLabel}</span>
                    <span className={`driver-pill ${d.kind}`}>
                      {d.kind === "claude-cli" ? "claude" : d.kind === "codex-cli" ? "codex" : "fast"}
                    </span>
                  </div>
                  <span style={{ fontSize: 11, color: "var(--text-dim)" }}>
                    {d.kind === "claude-cli"
                      ? "Real Anthropic arm64 binary"
                      : d.kind === "codex-cli"
                      ? "Real OpenAI Rust binary"
                      : "Instant JS harness / Demo"}
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* Filter Input + ⌘K Palette Trigger */}
      <div className="sidebar-search-wrap">
        <div className="sidebar-search">
          <Search size={12} />
          <input
            placeholder="Filter threads…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
        <button
          className="btn-icon"
          style={{ width: 26, height: 26, border: "1px solid var(--border)" }}
          onClick={onOpenCommandPalette}
          title="Command Palette (⌘K)"
        >
          <Command size={12} />
        </button>
      </div>

      {/* Inbox Thread List (Pinned + Active) */}
      <div className="thread-inbox">
        {(() => {
          const pinned = filteredThreads.filter((t) => t.pinned);
          const unpinned = filteredThreads.filter((t) => !t.pinned);
          const renderCard = (t: ThreadRecord) => {
            const active = t.id === activeThreadId;
            const dotClass =
              t.status === "running"
                ? "running"
                : t.status === "error"
                ? "error"
                : t.messages.length > 0
                ? "ready"
                : "idle";
            return (
              <div
                key={t.id}
                className={`thread-card ${active ? "active" : ""}`}
                onClick={() => onSelectThread(t.id)}
              >
                <div className="thread-card-row">
                  <span className={`status-dot ${dotClass}`} />
                  <span className="thread-card-title">{t.title}</span>
                  <button
                    className="thread-del"
                    style={t.pinned ? { opacity: 1, color: "var(--text-muted)" } : undefined}
                    title={t.pinned ? "Unpin thread" : "Pin thread"}
                    onClick={(e) => {
                      e.stopPropagation();
                      onTogglePinThread(t.id);
                    }}
                  >
                    <Pin size={11} />
                  </button>
                  {threads.length > 1 && (
                    <button
                      className="thread-del"
                      title="Delete thread"
                      onClick={(e) => {
                        e.stopPropagation();
                        onDeleteThread(t.id);
                      }}
                    >
                      <Trash2 size={11} />
                    </button>
                  )}
                </div>
                <div className="thread-card-sub">
                  <span className={`driver-pill ${t.driver}`}>
                    {t.driver === "claude-cli"
                      ? "claude"
                      : t.driver === "codex-cli"
                      ? "codex"
                      : "harness"}
                  </span>
                  <span>{relativeTime(t.updatedAt)}</span>
                </div>
              </div>
            );
          };

          return (
            <>
              {pinned.length > 0 && (
                <>
                  <div className="sidebar-section-label" style={{ paddingLeft: 4 }}>
                    <span>Pinned</span>
                    <span>{pinned.length}</span>
                  </div>
                  {pinned.map(renderCard)}
                </>
              )}
              <div className="sidebar-section-label" style={{ paddingLeft: 4 }}>
                <span>Threads</span>
                <span>{unpinned.length}</span>
              </div>
              {unpinned.map(renderCard)}
            </>
          );
        })()}
      </div>

      {/* Collapsible Workspace Files */}
      <div className="sidebar-workspace">
        <div className="sidebar-workspace-header" onClick={() => setFilesOpen((v) => !v)}>
          <span style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0 }}>
            {filesOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
            <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {repoName ? repoName : "/workspace"}
            </span>
            {hasLocalHandle && (
              <span
                style={{
                  fontSize: 9.5,
                  color: "var(--green)",
                  background: "var(--green-soft)",
                  padding: "0 5px",
                  borderRadius: 4,
                  fontFamily: "var(--font-mono)",
                }}
              >
                linked
              </span>
            )}
          </span>
          <span style={{ display: "inline-flex", alignItems: "center", gap: 2 }}>
            <button className="btn-icon" style={{ width: 22, height: 22 }} onClick={handleNewFile} title="New file">
              <FilePlus size={12} />
            </button>
            <button
              className="btn-icon"
              style={{ width: 22, height: 22 }}
              onClick={(e) => {
                e.stopPropagation();
                if (canPickDir) onOpenLocalDirectory();
                else folderInputRef.current?.click();
              }}
              title="Open local folder into isolated /workspace"
            >
              <FolderInput size={12} />
            </button>
            <input
              ref={folderInputRef}
              type="file"
              multiple
              webkitdirectory=""
              style={{ display: "none" }}
              onChange={(e) => {
                if (e.target.files && e.target.files.length > 0) {
                  onImportFiles(e.target.files);
                  e.target.value = "";
                }
              }}
            />
          </span>
        </div>

        {filesOpen && <div className="explorer-tree">{renderNodes(tree)}</div>}
      </div>

      {/* Clean Bottom Sandbox Status Footer */}
      <div className="sidebar-footer">
        <div className="vm-status-row" title={telemetry.error || telemetry.stage}>
          <span style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0 }}>
            <span
              className={`status-dot ${
                telemetry.status === "ready"
                  ? "ready"
                  : telemetry.status === "error"
                  ? "error"
                  : "running"
              }`}
            />
            <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {telemetry.status === "ready"
                ? `Linux 7.3 · ${telemetry.cpus}c · ${telemetry.memoryMiB}M`
                : telemetry.stage}
            </span>
          </span>
          <div style={{ display: "inline-flex", alignItems: "center", gap: 2, flexShrink: 0 }}>
            <button
              className="btn-icon"
              style={{ width: 24, height: 24 }}
              onClick={onToggleAppearance}
              title={`Switch to ${activeAppearance === "dark" ? "Light (Paper)" : "Dark (Obsidian)"} theme`}
            >
              {activeAppearance === "dark" ? <Sun size={12.5} /> : <Moon size={12.5} />}
            </button>
            <button className="btn-icon" style={{ width: 24, height: 24 }} onClick={onOpenSettings} title="Settings (⌘,)">
              <Settings size={13} />
            </button>
          </div>
        </div>

        <div className="vm-status-actions">
          <button
            className="mini-pill"
            disabled={telemetry.status === "booting"}
            onClick={onToggleNetwork}
            title="Click to toggle Wisp Net vs Air-gapped mode"
          >
            {telemetry.networkEnabled ? (
              <>
                <Wifi size={10} color="var(--green)" />
                <span>Wisp</span>
              </>
            ) : (
              <>
                <WifiOff size={10} color="var(--text-dim)" />
                <span>Air-gapped</span>
              </>
            )}
          </button>

          <span className="mini-pill" style={{ cursor: "default" }} title="Workspace & threads auto-saved to IndexedDB">
            <Database
              size={10}
              color={persistenceStatus === "saved" ? "var(--green)" : "var(--amber)"}
            />
            <span>{persistenceStatus === "saving" ? "Saving" : "IDB"}</span>
          </span>

          {(telemetry.agentClis.claude || telemetry.agentClis.codex) && (
            <span
              className="mini-pill"
              style={{ cursor: "default" }}
              title={`Agent CLIs ready: ${[
                telemetry.agentClis.claude ? "claude" : null,
                telemetry.agentClis.codex ? "codex" : null,
              ]
                .filter(Boolean)
                .join(", ")}`}
            >
              <span>CLIs</span>
            </span>
          )}
        </div>
      </div>
    </aside>
  );
}
