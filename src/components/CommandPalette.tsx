import { useEffect, useMemo, useRef, useState } from "react";
import {
  Camera,
  FolderInput,
  GitBranch,
  MessageSquare,
  Package,
  Palette,
  Plus,
  RefreshCw,
  Search,
  Settings,
  Snowflake,
  Sparkles,
  Terminal,
  Undo2,
  Wifi,
  Zap,
} from "lucide-react";
import type { DriverKind, ThreadRecord } from "../controlPlane/contracts";
import type { T3ThemeDefinition } from "../theme/themes";
import type { WorkbenchTab } from "./WorkspacePane";

interface CommandItem {
  id: string;
  section: string;
  label: string;
  hint?: string;
  icon: React.ReactNode;
  run: () => void;
}

interface CommandPaletteProps {
  threads: ThreadRecord[];
  themes: T3ThemeDefinition[];
  activeThemeId: string;
  isFrozen: boolean;
  onClose: () => void;
  onSelectThread: (id: string) => void;
  onCreateThread: (driver: DriverKind) => void;
  onSelectTheme: (themeId: string) => void;
  onOpenDrawerTab: (tab: WorkbenchTab) => void;
  onOpenCanvas: () => void;
  onFreezeOrResumeVm: () => void;
  onExportCapsule: () => void;
  onRunInTerminal: (cmd: string) => void;
  onRefreshModels: () => void;
  onOpenLocalFolder: () => void;
  onCreateSnapshot: () => void;
  onRewindSnapshot: () => void;
  onToggleNetwork: () => void;
  onOpenSettings: () => void;
}

export function CommandPalette({
  threads,
  themes,
  activeThemeId,
  isFrozen,
  onClose,
  onSelectThread,
  onCreateThread,
  onSelectTheme,
  onOpenDrawerTab,
  onOpenCanvas,
  onFreezeOrResumeVm,
  onExportCapsule,
  onRunInTerminal,
  onRefreshModels,
  onOpenLocalFolder,
  onCreateSnapshot,
  onRewindSnapshot,
  onToggleNetwork,
  onOpenSettings,
}: CommandPaletteProps) {
  const [query, setQuery] = useState("");
  const [idx, setIdx] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const allCommands = useMemo<CommandItem[]>(() => {
    const items: CommandItem[] = [
      {
        id: "new-claude",
        section: "Threads",
        label: "New Claude CLI Thread",
        hint: "Real arm64 claude",
        icon: <Plus size={14} color="var(--claude)" />,
        run: () => onCreateThread("claude-cli"),
      },
      {
        id: "new-codex",
        section: "Threads",
        label: "New Codex CLI Thread",
        hint: "Real arm64 Rust codex",
        icon: <Plus size={14} color="var(--codex)" />,
        run: () => onCreateThread("codex-cli"),
      },
      {
        id: "new-harness",
        section: "Threads",
        label: "New Browser Harness Thread",
        hint: "Instant JS / Demo",
        icon: <Plus size={14} color="var(--harness)" />,
        run: () => onCreateThread("native-harness"),
      },
      {
        id: "freeze-vm",
        section: "Wasm",
        label: isFrozen ? "Instant Resume Frozen Linux RAM" : "Freeze Live Linux RAM Snapshot",
        hint: isFrozen ? "Wake in ~150ms" : "Pause OS + processes in RAM",
        icon: isFrozen ? <Zap size={14} color="var(--amber)" /> : <Snowflake size={14} color="var(--blue)" />,
        run: onFreezeOrResumeVm,
      },
      {
        id: "export-capsule",
        section: "Wasm",
        label: "Export Portable .wbox.json Capsule",
        hint: "Files + threads + snapshots",
        icon: <Package size={14} />,
        run: onExportCapsule,
      },
      {
        id: "open-canvas",
        section: "Wasm",
        label: "Open Live Canvas (wc-render)",
        hint: "Guest HTML/SVG artifacts",
        icon: <Sparkles size={14} />,
        run: onOpenCanvas,
      },
      {
        id: "wc-help",
        section: "Wasm",
        label: "List Guest -> Browser Commands (wc-help)",
        hint: "wc-render, wc-open, wc-clip...",
        icon: <Terminal size={14} />,
        run: () => onRunInTerminal("wc-help\n"),
      },
      {
        id: "refresh-models",
        section: "Actions",
        label: "Refresh Live Provider Models",
        hint: "Query Anthropic, OpenAI & Codex",
        icon: <RefreshCw size={14} />,
        run: onRefreshModels,
      },
      {
        id: "open-diff",
        section: "Panels",
        label: "Open Diff & Git Patch Drawer",
        icon: <GitBranch size={14} />,
        run: () => onOpenDrawerTab("changes"),
      },
      {
        id: "open-term",
        section: "Panels",
        label: "Toggle Linux Terminal",
        hint: "⌘J",
        icon: <Terminal size={14} />,
        run: () => onOpenDrawerTab("terminal"),
      },
      {
        id: "open-folder",
        section: "Workspace",
        label: "Open Local Folder into /workspace",
        icon: <FolderInput size={14} />,
        run: onOpenLocalFolder,
      },
      {
        id: "snapshot",
        section: "Workspace",
        label: "Save Workspace Snapshot",
        icon: <Camera size={14} />,
        run: onCreateSnapshot,
      },
      {
        id: "rewind",
        section: "Workspace",
        label: "Rewind to Latest Snapshot",
        icon: <Undo2 size={14} />,
        run: onRewindSnapshot,
      },
      {
        id: "toggle-net",
        section: "Sandbox",
        label: "Toggle Wisp Net / Air-gapped Mode",
        icon: <Wifi size={14} />,
        run: onToggleNetwork,
      },
      {
        id: "open-settings",
        section: "Settings",
        label: "Open Settings (Keys, Themes & VM)",
        hint: "⌘,",
        icon: <Settings size={14} />,
        run: onOpenSettings,
      },
    ];

    for (const t of threads) {
      items.push({
        id: `thr-${t.id}`,
        section: "Switch Thread",
        label: t.title,
        hint: t.driver,
        icon: <MessageSquare size={14} />,
        run: () => onSelectThread(t.id),
      });
    }

    for (const th of themes) {
      items.push({
        id: `theme-${th.id}`,
        section: "Themes",
        label: `Theme: ${th.name}`,
        hint: th.id === activeThemeId ? "active" : th.appearance,
        icon: <Palette size={14} />,
        run: () => onSelectTheme(th.id),
      });
    }

    return items;
  }, [
    threads,
    themes,
    activeThemeId,
    isFrozen,
    onCreateThread,
    onFreezeOrResumeVm,
    onExportCapsule,
    onOpenCanvas,
    onRunInTerminal,
    onRefreshModels,
    onOpenDrawerTab,
    onOpenLocalFolder,
    onCreateSnapshot,
    onRewindSnapshot,
    onToggleNetwork,
    onOpenSettings,
    onSelectThread,
    onSelectTheme,
  ]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return allCommands.slice(0, 14);
    return allCommands
      .filter(
        (c) =>
          c.label.toLowerCase().includes(q) ||
          c.section.toLowerCase().includes(q) ||
          (c.hint || "").toLowerCase().includes(q)
      )
      .slice(0, 14);
  }, [allCommands, query]);

  useEffect(() => {
    setIdx(0);
  }, [query]);

  const execute = (item: CommandItem | undefined) => {
    if (!item) return;
    onClose();
    item.run();
  };

  return (
    <div className="modal-backdrop" onClick={onClose} style={{ alignItems: "flex-start", paddingTop: "12vh" }}>
      <div
        className="modal-card"
        style={{ maxWidth: 540 }}
        onClick={(e) => e.stopPropagation()}
      >
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 10,
            padding: "11px 14px",
            borderBottom: "1px solid var(--border)",
          }}
        >
          <Search size={15} color="var(--text-dim)" />
          <input
            ref={inputRef}
            placeholder="Type a command, switch thread, or change theme…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setIdx((i) => (filtered.length ? (i + 1) % filtered.length : 0));
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                setIdx((i) => (filtered.length ? (i - 1 + filtered.length) % filtered.length : 0));
              } else if (e.key === "Enter") {
                e.preventDefault();
                execute(filtered[idx]);
              } else if (e.key === "Escape") {
                e.preventDefault();
                onClose();
              }
            }}
            style={{
              flex: 1,
              border: "none",
              outline: "none",
              background: "transparent",
              fontSize: 13.5,
              color: "var(--text)",
            }}
          />
          <span className="t3-env-tag">ESC</span>
        </div>

        <div style={{ maxHeight: 360, overflowY: "auto", padding: 6, display: "flex", flexDirection: "column", gap: 2 }}>
          {filtered.length === 0 ? (
            <div style={{ padding: "18px 12px", textAlign: "center", color: "var(--text-dim)", fontSize: 12.5 }}>
              No matching commands
            </div>
          ) : (
            filtered.map((item, i) => (
              <button
                key={item.id}
                className={`slash-item ${i === idx ? "active" : ""}`}
                style={{ padding: "8px 10px" }}
                onMouseEnter={() => setIdx(i)}
                onClick={() => execute(item)}
              >
                <span style={{ display: "inline-flex", alignItems: "center", gap: 9, minWidth: 0 }}>
                  {item.icon}
                  <span style={{ color: "var(--text)", fontWeight: 500, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {item.label}
                  </span>
                </span>
                <span style={{ display: "inline-flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
                  {item.hint && <span className="slash-desc">{item.hint}</span>}
                  <span className="t3-env-tag">{item.section}</span>
                </span>
              </button>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
