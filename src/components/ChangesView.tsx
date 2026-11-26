import { useState } from "react";
import {
  Archive,
  Check,
  Copy,
  Download,
  FolderSync,
  GitBranch,
  RotateCcw,
} from "lucide-react";
import { buildGitPatch } from "../agent/gitPatch";
import type { WorkspaceFileChange } from "../types";

interface ChangesViewProps {
  changes: WorkspaceFileChange[];
  repoName: string | null;
  hasLocalHandle: boolean;
  isKernelReady: boolean;
  onOpenFile: (guestPath: string) => void;
  onRevertFile: (relPath: string) => void;
  onApplyToLocalFolder: () => Promise<void>;
  onDownloadTarGz: () => Promise<void>;
}

export function ChangesView({
  changes,
  repoName,
  hasLocalHandle,
  isKernelReady,
  onOpenFile,
  onRevertFile,
  onApplyToLocalFolder,
  onDownloadTarGz,
}: ChangesViewProps) {
  const [copied, setCopied] = useState(false);
  const [applying, setApplying] = useState(false);
  const [exportingTar, setExportingTar] = useState(false);
  const [statusNote, setStatusNote] = useState<string | null>(null);

  const totalAdditions = changes.reduce((sum, c) => sum + c.additions, 0);
  const totalDeletions = changes.reduce((sum, c) => sum + c.deletions, 0);
  const fullPatch = buildGitPatch(changes);

  const handleCopyPatch = async () => {
    if (!fullPatch) return;
    await navigator.clipboard.writeText(fullPatch);
    setCopied(true);
    setStatusNote("Copied git-apply patch to clipboard.");
    setTimeout(() => setCopied(false), 1800);
  };

  const handleDownloadPatch = () => {
    if (!fullPatch) return;
    const blob = new Blob([fullPatch], { type: "text/x-patch;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${repoName || "workspace"}-changes.patch`;
    a.click();
    URL.revokeObjectURL(url);
    setStatusNote(`Downloaded ${repoName || "workspace"}-changes.patch (apply with: git apply <file>)`);
  };

  const handleApplyLocal = async () => {
    setApplying(true);
    setStatusNote(null);
    try {
      await onApplyToLocalFolder();
      setStatusNote(`Applied ${changes.length} file change${changes.length === 1 ? "" : "s"} to local folder "${repoName}".`);
    } catch (err) {
      setStatusNote(`Write-back failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setApplying(false);
    }
  };

  const handleTarGz = async () => {
    setExportingTar(true);
    setStatusNote(null);
    try {
      await onDownloadTarGz();
    } catch (err) {
      setStatusNote(`Tar export failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setExportingTar(false);
    }
  };

  const badgeStyle = (kind: WorkspaceFileChange["kind"]) => {
    if (kind === "added") return { color: "var(--green)", bg: "var(--green-soft)", label: "A" };
    if (kind === "deleted") return { color: "var(--red)", bg: "var(--red-soft)", label: "D" };
    return { color: "var(--amber)", bg: "var(--amber-soft)", label: "M" };
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", flex: 1, minHeight: 0 }}>
      <div className="changes-toolbar">
        <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
          <GitBranch size={13} color="var(--accent)" />
          <span style={{ fontWeight: 600, fontSize: 12 }}>
            {changes.length} changed file{changes.length === 1 ? "" : "s"}
          </span>
          {changes.length > 0 && (
            <span style={{ fontFamily: "var(--font-mono)", fontSize: 11.5 }}>
              <span style={{ color: "var(--green)" }}>+{totalAdditions}</span>{" "}
              <span style={{ color: "var(--red)" }}>-{totalDeletions}</span>
            </span>
          )}
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 5, flexWrap: "wrap" }}>
          <button
            className="btn btn-xs"
            disabled={changes.length === 0}
            onClick={() => void handleCopyPatch()}
            title="Copy git apply compatible patch"
          >
            {copied ? <Check size={12} color="var(--green)" /> : <Copy size={12} />}
            <span>{copied ? "Copied" : "Copy Patch"}</span>
          </button>

          <button
            className="btn btn-xs"
            disabled={changes.length === 0}
            onClick={handleDownloadPatch}
            title="Download .patch file for git apply"
          >
            <Download size={12} />
            <span>.patch</span>
          </button>

          <button
            className="btn btn-xs"
            disabled={!isKernelReady || exportingTar}
            onClick={() => void handleTarGz()}
            title="Package entire /workspace as .tar.gz inside Linux"
          >
            <Archive size={12} />
            <span>{exportingTar ? "Packing..." : ".tar.gz"}</span>
          </button>

          {hasLocalHandle && (
            <button
              className="btn btn-xs btn-primary"
              disabled={changes.length === 0 || applying}
              onClick={() => void handleApplyLocal()}
              title={`Write reviewed changes back to local folder "${repoName}"`}
            >
              <FolderSync size={12} />
              <span>{applying ? "Applying..." : `Apply to ${repoName || "Folder"}`}</span>
            </button>
          )}
        </div>
      </div>

      {statusNote && (
        <div
          style={{
            padding: "6px 12px",
            background: "var(--bg-surface)",
            borderBottom: "1px solid var(--border)",
            fontFamily: "var(--font-mono)",
            fontSize: 11,
            color: "var(--text-muted)",
          }}
        >
          {statusNote}
        </div>
      )}

      <div className="inspector-scroll">
        {changes.length === 0 ? (
          <div style={{ color: "var(--text-dim)", padding: "14px 4px", fontSize: 12.5 }}>
            Working tree is clean relative to baseline.
            <br />
            <br />
            Edit files via the agent, Editor, or Linux terminal — every diff will appear here ready
            for <code>git apply</code> export or direct write-back to a connected local folder.
          </div>
        ) : (
          changes.map((change) => {
            const b = badgeStyle(change.kind);
            const diffLines = change.patch.split("\n").slice(0, 260);
            return (
              <div key={change.path} className="tool-row-card">
                <div className="tool-row-head" style={{ cursor: "default" }}>
                  <div className="tool-row-left">
                    <span
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        justifyContent: "center",
                        width: 18,
                        height: 18,
                        borderRadius: 4,
                        fontSize: 10.5,
                        fontWeight: 700,
                        color: b.color,
                        background: b.bg,
                      }}
                    >
                      {b.label}
                    </span>
                    <span
                      style={{ color: "var(--text)", cursor: "pointer" }}
                      onClick={() => change.kind !== "deleted" && onOpenFile(change.guestPath)}
                    >
                      {change.path}
                    </span>
                  </div>

                  <div className="tool-row-right">
                    <span style={{ color: "var(--green)" }}>+{change.additions}</span>
                    <span style={{ color: "var(--red)" }}>-{change.deletions}</span>
                    <button
                      className="btn btn-ghost btn-xs"
                      onClick={() => onRevertFile(change.path)}
                      title={`Revert ${change.path} back to baseline`}
                    >
                      <RotateCcw size={11} /> Revert
                    </button>
                  </div>
                </div>

                <div className="tool-detail" style={{ maxHeight: 340 }}>
                  <div className="diff-block">
                    {diffLines.map((line, i) => {
                      let cls = "ctx";
                      if (line.startsWith("+") && !line.startsWith("+++")) cls = "add";
                      else if (line.startsWith("-") && !line.startsWith("---")) cls = "del";
                      return (
                        <div key={i} className={`diff-line ${cls}`}>
                          {line}
                        </div>
                      );
                    })}
                  </div>
                </div>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
