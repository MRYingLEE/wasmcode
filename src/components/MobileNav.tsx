import { Activity, FileCode2, GitBranch, Globe, MessageSquare, Terminal } from "lucide-react";
import type { WorkbenchTab } from "./WorkspacePane";

export type MobileView = "chat" | WorkbenchTab;

interface MobileNavProps {
  active: MobileView;
  changeCount: number;
  canvasCount: number;
  onSelect: (view: MobileView) => void;
}

const ITEMS: Array<{ view: MobileView; label: string; icon: typeof Terminal }> = [
  { view: "chat", label: "Chat", icon: MessageSquare },
  { view: "terminal", label: "Terminal", icon: Terminal },
  { view: "changes", label: "Diff", icon: GitBranch },
  { view: "editor", label: "Editor", icon: FileCode2 },
  { view: "preview", label: "Preview", icon: Globe },
  { view: "inspector", label: "VM", icon: Activity },
];

/** Phone-only bottom bar. It replaces the header toggles and the drawer's tab strip. */
export function MobileNav({ active, changeCount, canvasCount, onSelect }: MobileNavProps) {
  return (
    <nav className="mobile-nav" aria-label="Views">
      {ITEMS.map(({ view, label, icon: Icon }) => {
        const count = view === "changes" ? changeCount : view === "preview" ? canvasCount : 0;
        return (
          <button
            key={view}
            className="mobile-nav-item"
            aria-current={active === view ? "page" : undefined}
            onClick={() => onSelect(view)}
          >
            <span className="mobile-nav-icon">
              <Icon size={18} />
              {count > 0 && <span className="icon-badge">{count > 99 ? "99+" : count}</span>}
            </span>
            <span>{label}</span>
          </button>
        );
      })}
    </nav>
  );
}
