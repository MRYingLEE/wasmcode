import { useEffect, useRef, useState } from "react";
import { CheckCircle2, Download, Trash2, X } from "lucide-react";
import {
  AGENT_CLI_IDS,
  AGENT_CLI_PACKAGES,
  formatMegabytes,
  type AgentCliId,
  type AgentInstallProgress,
} from "../sandbox/agentInstall";
import type { KernelTelemetry } from "../types";

interface AgentCliPanelProps {
  telemetry: KernelTelemetry;
  onInstall: (
    id: AgentCliId,
    opts: { onProgress: (p: AgentInstallProgress) => void; signal: AbortSignal }
  ) => Promise<void>;
  onRemove: (id: AgentCliId) => Promise<void>;
}

interface RowState {
  progress: AgentInstallProgress | null;
  removing: boolean;
  error: string | null;
}

const IDLE_ROW: RowState = { progress: null, removing: false, error: null };

/**
 * Lists the vendor CLIs and installs them into the VM on request. The download
 * goes from the vendor's npm package to the user's browser; this site hosts none of it.
 */
export function AgentCliPanel({ telemetry, onInstall, onRemove }: AgentCliPanelProps) {
  const [rows, setRows] = useState<Record<AgentCliId, RowState>>({ claude: IDLE_ROW, codex: IDLE_ROW });
  const aborts = useRef<Partial<Record<AgentCliId, AbortController>>>({});
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const patchRow = (id: AgentCliId, patch: Partial<RowState>) => {
    if (!mounted.current) return;
    setRows((prev) => ({ ...prev, [id]: { ...prev[id], ...patch } }));
  };

  const vmReady = telemetry.status === "ready";
  const fromImage = telemetry.agentClis.source === "image";
  const anyInstalling = AGENT_CLI_IDS.some((id) => rows[id].progress !== null);

  const install = async (id: AgentCliId) => {
    const ac = new AbortController();
    aborts.current[id] = ac;
    patchRow(id, { error: null, progress: { phase: "download", loaded: 0, total: AGENT_CLI_PACKAGES[id].tarballBytes } });
    try {
      await onInstall(id, { onProgress: (progress) => patchRow(id, { progress }), signal: ac.signal });
      patchRow(id, { progress: null });
    } catch (err) {
      patchRow(id, {
        progress: null,
        error: ac.signal.aborted ? null : err instanceof Error ? err.message : String(err),
      });
    } finally {
      delete aborts.current[id];
    }
  };

  const remove = async (id: AgentCliId) => {
    patchRow(id, { removing: true, error: null });
    try {
      await onRemove(id);
    } catch (err) {
      patchRow(id, { error: err instanceof Error ? err.message : String(err) });
    } finally {
      patchRow(id, { removing: false });
    }
  };

  let blocker: string | null = null;
  if (!vmReady) blocker = "Boot the Linux VM to install an agent CLI.";
  else if (!telemetry.persistentDisk && !fromImage) {
    blocker = "Turn on the persistent Linux disk (Storage tab) and reboot: the binaries are kept there.";
  }

  return (
    <div className="stat-card" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
      <span className="stat-label">AGENT CLIS</span>

      {AGENT_CLI_IDS.map((id) => {
        const pkg = AGENT_CLI_PACKAGES[id];
        const row = rows[id];
        const version = telemetry.agentClis[id];
        const installing = row.progress !== null;
        const pct = row.progress ? Math.min(100, Math.round((row.progress.loaded / row.progress.total) * 100)) : 0;

        return (
          <div key={id} style={{ display: "flex", flexDirection: "column", gap: 5 }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, fontSize: 12 }}>
              <span style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                <span className={`driver-pill ${id}-cli`}>{id}</span>
                <span>{pkg.label}</span>
                {version ? (
                  <span style={{ color: "var(--green)", display: "inline-flex", alignItems: "center", gap: 4 }}>
                    <CheckCircle2 size={12} />
                    {version === "image" ? "From agents image" : `Installed ${version}`}
                  </span>
                ) : (
                  <span style={{ color: "var(--text-dim)" }}>Not installed</span>
                )}
              </span>

              {installing ? (
                <button className="btn btn-xs" onClick={() => aborts.current[id]?.abort()}>
                  <X size={11} /> Cancel
                </button>
              ) : version && !fromImage ? (
                <button
                  className="btn btn-xs"
                  disabled={!vmReady || row.removing || anyInstalling}
                  onClick={() => void remove(id)}
                >
                  <Trash2 size={11} /> {row.removing ? "Removing" : "Remove"}
                </button>
              ) : !version ? (
                <button
                  className="btn btn-xs btn-primary"
                  disabled={blocker !== null || anyInstalling}
                  onClick={() => void install(id)}
                >
                  <Download size={11} /> Install ({formatMegabytes(pkg.tarballBytes)})
                </button>
              ) : null}
            </div>

            {installing && row.progress && (
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <div
                  role="progressbar"
                  aria-label={`${pkg.label} install progress`}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={pct}
                  style={{ flex: 1, height: 4, borderRadius: 2, background: "var(--border-strong)", overflow: "hidden" }}
                >
                  <div style={{ width: `${pct}%`, height: "100%", background: "var(--green)", transition: "width 0.15s linear" }} />
                </div>
                <span style={{ color: "var(--text-dim)", fontFamily: "var(--font-mono)", fontSize: 10.5, whiteSpace: "nowrap" }}>
                  {row.progress.phase === "download"
                    ? `${formatMegabytes(row.progress.loaded)} / ${formatMegabytes(row.progress.total)}`
                    : "Verifying SHA-256"}
                </span>
              </div>
            )}

            {row.error && (
              <div role="alert" style={{ color: "var(--red)", fontSize: 11.5, lineHeight: 1.4 }}>
                {row.error}
              </div>
            )}

            {!version && !installing && (
              <div style={{ color: "var(--text-dim)", fontSize: 11, lineHeight: 1.4 }}>
                {pkg.vendor}&apos;s own build, version {pkg.version}, from npm package <code>{pkg.npmPackage}</code>.
                Licence:{" "}
                <a
                  href={pkg.licenseUrl}
                  target="_blank"
                  rel="noreferrer"
                  style={{ color: "var(--text-muted)", textUnderlineOffset: 2 }}
                >
                  {pkg.license}
                </a>
                .
              </div>
            )}
          </div>
        );
      })}

      <div className="field-note" style={{ margin: 0 }}>
        {blocker ??
          (fromImage
            ? "These binaries come from the agents image mounted at /opt/agents."
            : "Install downloads the vendor's package from registry.npmjs.org straight to your browser, checks the binary's SHA-256, and keeps it on the VM's persistent disk. This site does not host or modify the binaries.")}
      </div>
    </div>
  );
}
