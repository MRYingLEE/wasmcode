import {
  checkSupport,
  ConsoleRouter,
  createKernel,
  DEFAULT_WISP_SERVERS,
  encodeSnapshot,
  MemoryFs,
  resetDataDisk,
  webCpuBlocker,
  type BootProgress,
  type CommandsOption,
  type DiskSpec,
  type ExecResult,
  type HostCommandContext,
  type KernelHandle,
  type KernelSnapshot,
  type NetSpec,
  type Pty,
  type Subprocess,
} from "unkernel/web";
import { resolveAnthropicCredential, resolveOpenAiBridgeCredential } from "../controlPlane/credentials";
import { HostVsockApiBridge, type ProxyLogEntry } from "../controlPlane/vsockApiBridge";
import type {
  AgentSettings,
  CanvasArtifact,
  CpuPreference,
  DistroProfile,
  FileNode,
  FrozenVmInfo,
  HostCommandLog,
  KernelTelemetry,
  PersistenceStatus,
  WorkspaceBinaryEntry,
  WorkspaceEntry,
  WorkspaceFileChange,
  WorkspaceManifestEntry,
  WorkspaceSnapshot,
  WorkspaceSnapshotEntry,
} from "../types";
import type { PersistenceWriteStats, SnapshotWriteStats } from "./persistence";
import { STARTER_FILES } from "./starterFiles";
import {
  buildAtomicRestoreScript,
  buildRestoreRecoveryScript,
  buildUstarArchive,
  isInternalWorkspaceEntry,
} from "./workspaceArchive";
import { execWithDeadline } from "./vmExec";
import {
  AGENT_CLI_PACKAGES,
  AgentInstallError,
  NO_AGENT_CLIS,
  agentInstallErrorFromStderr,
  buildAgentDetectScript,
  buildAgentInstallScript,
  buildAgentRemoveScript,
  countingStream,
  parseAgentAvailability,
  type AgentCliAvailability,
  type AgentCliId,
  type AgentInstallProgress,
} from "./agentInstall";
import {
  MAX_IN_MEMORY_SNAPSHOTS,
  MAX_PERSISTED_SNAPSHOTS,
  WorkspaceStorage,
  type FsChangeListener,
  type HydrateResult,
  type PersistenceListener,
  type RestoreExecutor,
  type SnapshotsListener,
} from "./workspaceStorage";

export { MAX_IN_MEMORY_SNAPSHOTS, MAX_PERSISTED_SNAPSHOTS };
export const LINUX_DATA_DISK_NAME = "claude-code-linux";

export interface BootOptions {
  memoryMiB: number;
  cpus: CpuPreference;
  enableNetwork: boolean;
  wispUrl?: string;
  distro: DistroProfile;
  persistLinuxDisk: boolean;
  enableRealClis: boolean;
}

function resolveCpuCount(pref: CpuPreference): number {
  if (webCpuBlocker({ worker: true })) return 1;
  if (pref !== "auto") return pref;
  const hw = typeof navigator !== "undefined" ? navigator.hardwareConcurrency || 4 : 4;
  return Math.min(4, Math.max(2, Math.floor(hw / 2)));
}

type TelemetryListener = (t: KernelTelemetry) => void;
type LogListener = (line: string) => void;
type HostCommandLogListener = (logs: HostCommandLog[]) => void;

export interface HostBridgeCallbacks {
  onOpenFile?: (guestPath: string) => void;
  onOpenPreview?: (url: string) => void;
  onRenderArtifact?: (artifact: CanvasArtifact) => void;
  onToast?: (message: string) => void;
  onCreateSnapshot?: (label: string) => void;
  onSelectTheme?: (themeId: string) => boolean;
}

async function readHostCommandStdin(ctx: HostCommandContext, maxBytes = 1024 * 1024): Promise<string> {
  const reader = ctx.stdin.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        chunks.push(value);
        total += value.byteLength;
      }
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    merged.set(c, off);
    off += c.byteLength;
  }
  return textDecoder.decode(merged);
}

function resolvePublicUrl(relPath: string): string {
  const base = (import.meta.env.BASE_URL || "/").replace(/\/+$/, "");
  const clean = relPath.replace(/^\/+/, "");
  return `${base}/${clean}`;
}

function getDistroUrl(profile: DistroProfile): string {
  const customBase = (import.meta.env.VITE_DISTRO_BASE_URL as string | undefined)?.trim();
  const filename = profile === "alpine-dev" ? "alpine-dev.erofs" : "alpine.erofs";
  if (customBase) {
    return `${customBase.replace(/\/+$/, "")}/${filename}`;
  }
  return resolvePublicUrl(`distros/${filename}`);
}

/** The optional agents image, or null when this build neither bundles one nor points at one. */
function getAgentsDiskUrl(): string | null {
  const customAgents = (import.meta.env.VITE_AGENTS_DISK_URL as string | undefined)?.trim();
  if (customAgents) return customAgents;
  if (!__WC_BUNDLED_AGENTS_IMAGE__) return null;
  return resolvePublicUrl("distros/agents.erofs");
}

function getKernelWasmUrl(): string {
  return resolvePublicUrl("unkernel.wasm");
}

export function resolveWispServers(customUrl?: string): string[] {
  const fromSetting = customUrl?.trim();
  const raw =
    fromSetting ||
    (import.meta.env?.VITE_WISP_URL as string | undefined)?.trim() ||
    "";
  if (raw) {
    const parsed = raw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (parsed.length > 0) return parsed;
  }
  return [...DEFAULT_WISP_SERVERS];
}

function buildRuntimeSpecs(
  opts: BootOptions,
  agentsAvailable: boolean
): { netSpec?: NetSpec; disks: DiskSpec[] } {
  const netSpec: NetSpec | undefined = opts.enableNetwork
    ? {
        kind: "net",
        backend: {
          kind: "wisp",
          servers: resolveWispServers(opts.wispUrl),
        },
      }
    : undefined;

  const disks: DiskSpec[] = [];
  if (opts.persistLinuxDisk) {
    disks.push({
      kind: "data",
      template: "bundled",
      mode: "persistent",
      name: LINUX_DATA_DISK_NAME,
      size: 512 * 1024 * 1024,
      optional: true,
    });
  }
  const agentsUrl = getAgentsDiskUrl();
  if (agentsAvailable && agentsUrl) {
    disks.push({
      kind: "http",
      url: agentsUrl,
      readOnly: true,
      prefetch: false,
      optional: true,
    });
  }

  return { netSpec, disks };
}

type AssetProbe = "present" | "absent" | "unknown";

/**
 * Ask a static host whether an image exists. "unknown" means the host did not
 * answer in time, which is not the same as a missing file.
 *
 * The probe is a one-byte Range request, the same kind the VM sends. A HEAD
 * makes a CDN compress the whole image to compute its length, which took 15 s
 * for alpine-dev.erofs on a cold GitHub Pages cache.
 */
async function probeAsset(url: string): Promise<AssetProbe> {
  const controller = new AbortController();
  const timer = globalThis.setTimeout(() => controller.abort(), 20_000);
  try {
    const resp = await fetch(url, { headers: { Range: "bytes=0-0" }, signal: controller.signal });
    resp.body?.cancel().catch(() => {});
    return resp.ok ? "present" : "absent";
  } catch {
    return "unknown";
  } finally {
    globalThis.clearTimeout(timer);
  }
}

const textDecoder = new TextDecoder("utf-8", { fatal: false });

function describeAgentClis(a: AgentCliAvailability): string {
  const parts: string[] = [];
  if (a.claude) parts.push(`claude ${a.claude}`);
  if (a.codex) parts.push(`codex ${a.codex}`);
  return parts.length > 0 ? `${parts.join(", ")} (${a.source})` : "none";
}

export class SandboxKernel {
  private vm: KernelHandle | null = null;
  private memFs: MemoryFs;
  private storage: WorkspaceStorage;

  private settingsGetter: () => AgentSettings = () => ({
    provider: "demo",
    apiKey: "",
    anthropicApiKey: "",
    openaiApiKey: "",
    model: "demo-scripted",
    baseUrl: "",
    permissionMode: "auto",
    enableNetwork: true,
    wispUrl: "",
    memoryMiB: 1024,
    cpus: "auto",
    distro: "alpine-dev",
    persistLinuxDisk: true,
    enableRealClis: true,
  });
  private apiBridge: HostVsockApiBridge;

  private telemetry: KernelTelemetry;
  private telemetryListeners = new Set<TelemetryListener>();
  private logListeners = new Set<LogListener>();
  private hostCmdListeners = new Set<HostCommandLogListener>();

  private hostCallbacks: HostBridgeCallbacks = {};
  private hostCommandLogs: HostCommandLog[] = [];
  private frozenSnapshot: {
    snapshot: KernelSnapshot;
    opts: BootOptions;
    info: FrozenVmInfo;
    agentsMounted: boolean;
    agentClis: AgentCliAvailability;
  } | null = null;
  private agentInstallBusy: AgentCliId | null = null;

  private logs: string[] = [];
  private statsTimer: ReturnType<typeof setInterval> | null = null;
  private bootPromise: Promise<void> | null = null;
  private currentOptions: BootOptions = {
    memoryMiB: 1024,
    cpus: "auto",
    enableNetwork: true,
    distro: "alpine-dev",
    persistLinuxDisk: true,
    enableRealClis: true,
  };

  constructor() {
    this.memFs = new MemoryFs();
    this.storage = new WorkspaceStorage({
      memFs: this.memFs,
      onLog: (line) => this.pushLog(line),
    });
    this.apiBridge = new HostVsockApiBridge(() => this.settingsGetter());
    this.seedEmptyWorkspace();
    this.telemetry = {
      status: "idle",
      stage: "Not booted",
      bootMs: null,
      memoryMiB: 1024,
      cpus: 1,
      uptimeMs: 0,
      jitCompiled: 0,
      transport: "worker",
      networkEnabled: true,
      distro: "alpine-dev",
      persistentDisk: true,
      agentsMounted: false,
      agentClis: NO_AGENT_CLIS,
      apiBridgeReady: false,
    };
  }

  public getStorage(): WorkspaceStorage {
    return this.storage;
  }

  public bindSettingsGetter(getter: () => AgentSettings): void {
    this.settingsGetter = getter;
  }

  public bindHostCallbacks(callbacks: HostBridgeCallbacks): void {
    this.hostCallbacks = callbacks;
  }

  public getHostCommandLogs(): HostCommandLog[] {
    return this.hostCommandLogs;
  }

  public onHostCommandLogs(fn: HostCommandLogListener): () => void {
    this.hostCmdListeners.add(fn);
    fn(this.hostCommandLogs);
    return () => this.hostCmdListeners.delete(fn);
  }

  private recordHostCommand(command: string, args: readonly string[]): void {
    this.hostCommandLogs = [
      {
        id: `hc_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        command,
        args: [...args],
        timestamp: Date.now(),
      },
      ...this.hostCommandLogs,
    ].slice(0, 60);
    for (const fn of this.hostCmdListeners) fn(this.hostCommandLogs);
  }

  private buildHostCommands(): CommandsOption {
    const resolveGuestPath = (raw: string, cwd: string) => {
      if (raw.startsWith("/")) return raw;
      const base = cwd.endsWith("/") ? cwd.slice(0, -1) : cwd;
      return `${base}/${raw}`;
    };

    return {
      "wc-help": (ctx) => {
        this.recordHostCommand("wc-help", ctx.args);
        return [
          "WASMCode Guest -> Browser Host Commands (/run/kw/bin):",
          "  wc-render [title|file]   Pipe HTML/SVG or pass a file to render in the Live Canvas",
          "  wc-open <path>           Open a /workspace file directly in the browser Editor",
          "  wc-preview <port|url>    Open the Web Preview tab (AF_VSOCK) to a guest server",
          "  wc-toast <message...>    Show a native toast notification in the browser UI",
          "  wc-clip [--paste]        Copy stdin to host clipboard, or --paste from clipboard",
          "  wc-snapshot [label]      Save an instant /workspace time-travel checkpoint",
          "  wc-theme <theme-id>      Switch UI + terminal theme (obsidian, paper, tokyo-night, ...)",
          "",
        ].join("\n");
      },
      "wc-open": (ctx) => {
        this.recordHostCommand("wc-open", ctx.args);
        const arg = ctx.args[0];
        if (!arg) {
          throw new Error("Usage: wc-open <path-inside-/workspace>");
        }
        const full = resolveGuestPath(arg, ctx.cwd || "/workspace");
        this.hostCallbacks.onOpenFile?.(full);
        return `Opened ${full} in browser editor\n`;
      },
      "wc-preview": (ctx) => {
        this.recordHostCommand("wc-preview", ctx.args);
        const arg = ctx.args[0] || "8000";
        const url = /^\d+$/.test(arg)
          ? `http://localhost:${arg}/`
          : /^https?:\/\//i.test(arg)
          ? arg
          : `http://localhost:8000/${arg.replace(/^\/+/, "")}`;
        this.hostCallbacks.onOpenPreview?.(url);
        return `Opened Preview for ${url}\n`;
      },
      "wc-toast": (ctx) => {
        this.recordHostCommand("wc-toast", ctx.args);
        const msg = ctx.args.join(" ").trim() || "Ping from Wasm Linux!";
        this.hostCallbacks.onToast?.(msg);
        return `Toast sent: ${msg}\n`;
      },
      "wc-snapshot": (ctx) => {
        this.recordHostCommand("wc-snapshot", ctx.args);
        const label = ctx.args.join(" ").trim() || `CLI snapshot (${new Date().toLocaleTimeString()})`;
        this.hostCallbacks.onCreateSnapshot?.(label);
        return `Checkpoint saved: ${label}\n`;
      },
      "wc-theme": (ctx) => {
        this.recordHostCommand("wc-theme", ctx.args);
        const id = ctx.args[0]?.trim();
        if (!id) {
          return "Available built-ins: obsidian, paper, anthropic-warm, midnight, catppuccin-mocha, tokyo-night, nord\n";
        }
        const ok = this.hostCallbacks.onSelectTheme?.(id);
        if (!ok) {
          throw new Error(`Unknown theme "${id}". Try: obsidian, paper, anthropic-warm, midnight, catppuccin-mocha, tokyo-night, nord`);
        }
        return `Switched theme to ${id}\n`;
      },
      "wc-clip": async (ctx) => {
        this.recordHostCommand("wc-clip", ctx.args);
        if (ctx.args.includes("--paste") || ctx.args.includes("-p")) {
          if (!navigator.clipboard?.readText) {
            throw new Error("Host clipboard read API unavailable in this browser context.");
          }
          const text = await navigator.clipboard.readText();
          return text;
        }
        const input = ctx.args.length > 0 ? ctx.args.join(" ") : await readHostCommandStdin(ctx);
        if (!navigator.clipboard?.writeText) {
          throw new Error("Host clipboard write API unavailable in this browser context.");
        }
        await navigator.clipboard.writeText(input);
        this.hostCallbacks.onToast?.(`Copied ${input.length} chars from Linux to clipboard`);
        return `Copied ${input.length} chars to host clipboard\n`;
      },
      "wc-render": async (ctx) => {
        this.recordHostCommand("wc-render", ctx.args);
        let raw = "";
        let title = "Live Canvas";

        const firstArg = ctx.args[0];
        if (firstArg) {
          const maybePath = resolveGuestPath(firstArg, ctx.cwd || "/workspace");
          const fileText = this.readWorkspaceFile(maybePath);
          if (fileText !== null) {
            raw = fileText;
            title = ctx.args.slice(1).join(" ").trim() || firstArg.split("/").pop() || "Live Canvas";
          } else {
            title = ctx.args.join(" ").trim();
          }
        }

        if (!raw) {
          raw = await readHostCommandStdin(ctx);
        }
        if (!raw.trim()) {
          throw new Error("Usage: echo '<h1>Hi</h1>' | wc-render [title]  OR  wc-render file.html [title]");
        }

        const trimmed = raw.trim();
        const html =
          trimmed.startsWith("<svg")
            ? `<!doctype html><html><body style="margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#09090b;color:#f4f4f5;padding:16px;box-sizing:border-box;">${trimmed}</body></html>`
            : raw;

        this.hostCallbacks.onRenderArtifact?.({
          id: `art_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          title,
          html,
          createdAt: Date.now(),
          source: "wc-render (Wasm Linux)",
        });
        return `Rendered "${title}" (${raw.length} bytes) in Live Canvas\n`;
      },
    };
  }

  public getFrozenVmInfo(): FrozenVmInfo | null {
    return this.frozenSnapshot?.info ?? null;
  }

  public exportFrozenVmBytes(): Uint8Array | null {
    if (!this.frozenSnapshot) return null;
    return encodeSnapshot(this.frozenSnapshot.snapshot);
  }

  /**
   * Freeze the entire running Linux kernel + RAM + CPU registers into a KernelSnapshot!
   */
  public async freezeLiveVm(label = "Frozen Linux RAM"): Promise<FrozenVmInfo> {
    if (!this.vm || this.telemetry.status !== "ready") {
      throw new Error("Linux sandbox must be running to freeze RAM.");
    }
    const vm = this.vm;
    const opts = { ...this.currentOptions };
    const agentsMounted = this.telemetry.agentsMounted;
    const agentClis = this.telemetry.agentClis;
    this.apiBridge.stop();
    if (this.statsTimer !== null) {
      clearInterval(this.statsTimer);
      this.statsTimer = null;
    }

    const snap = await vm.snapshot({ stop: true, dropCaches: true });
    this.vm = null;

    const info: FrozenVmInfo = {
      frozenAt: Date.now(),
      memoryMiB: opts.memoryMiB,
      byteLength: snap.memory.byteLength,
      cpus: snap.cpus ?? this.telemetry.cpus,
      label,
    };
    this.frozenSnapshot = { snapshot: snap, opts, info, agentsMounted, agentClis };

    this.pushLog(
      `[wasm-freeze] Frozen live Linux RAM (${(snap.memory.byteLength / (1024 * 1024)).toFixed(1)} MiB, ${info.cpus} CPU) — ready for instant resume`
    );
    this.emitTelemetry({
      status: "idle",
      stage: "Frozen in RAM (click Resume)",
      apiBridgeReady: false,
    });
    return info;
  }

  /**
   * Resume a previously frozen Linux RAM snapshot in milliseconds without cold-booting!
   */
  public async resumeFrozenVm(): Promise<number> {
    if (!this.frozenSnapshot) {
      throw new Error("No frozen Linux RAM snapshot available.");
    }
    const { snapshot, opts, agentsMounted, agentClis } = this.frozenSnapshot;
    const startedAt = performance.now();
    await this.shutdown();

    this.emitTelemetry({
      status: "booting",
      stage: "Resuming frozen Linux RAM snapshot...",
      error: undefined,
    });

    const { netSpec, disks } = buildRuntimeSpecs(opts, agentsMounted);

    const router = new ConsoleRouter({
      onKernelLine: (line) => this.pushLog(line),
      onUserOutput: (text) => this.pushLog(text),
    });

    const vm = await createKernel({
      worker: true,
      kernel: getKernelWasmUrl(),
      distro: getDistroUrl(opts.distro),
      disks,
      memoryMiB: opts.memoryMiB,
      cpus: snapshot.cpus ?? resolveCpuCount(opts.cpus),
      restore: snapshot,
      mounts: {
        "/workspace": this.memFs,
      },
      commands: this.buildHostCommands(),
      net: netSpec,
      onOutput: (bytes) => router.write(bytes),
      log: (msg) => this.pushLog(msg),
    });

    this.vm = vm;
    this.currentOptions = opts;

    let apiBridgeReady = false;
    try {
      await this.apiBridge.start(vm);
      apiBridgeReady = true;
    } catch {
      // bridge restart warning logged inside bridge
    }

    const resumeMs = Math.round(performance.now() - startedAt);
    const stats = vm.stats();

    this.emitTelemetry({
      status: "ready",
      stage: `Resumed from RAM in ${resumeMs}ms`,
      bootMs: resumeMs,
      memoryMiB: vm.memoryMiB,
      cpus: stats.cpus,
      uptimeMs: stats.uptimeMs,
      jitCompiled: stats.jit.compiled,
      transport: vm.transport,
      networkEnabled: opts.enableNetwork,
      distro: opts.distro,
      persistentDisk: opts.persistLinuxDisk,
      agentsMounted,
      agentClis,
      apiBridgeReady,
    });

    this.pushLog(`[wasm-freeze] Resumed frozen Linux kernel in ${resumeMs}ms (zero cold boot!)`);

    this.statsTimer = globalThis.setInterval(() => {
      if (!this.vm) return;
      const s = this.vm.stats();
      this.emitTelemetry({
        uptimeMs: s.uptimeMs,
        cpus: s.cpus,
        jitCompiled: s.jit.compiled,
      });
    }, 1500);

    vm.exited.then((res) => {
      if (this.vm === vm) {
        this.pushLog(`[sandbox] VM exited (${res.kind}, code=${res.code}): ${res.reason}`);
        this.emitTelemetry({
          status: "idle",
          stage: `Exited (${res.kind})`,
        });
      }
    });

    return resumeMs;
  }

  /**
   * Inspect Linux /proc/net/tcp & tcp6 to auto-detect running web/dev servers inside the guest.
   */
  public async scanListeningPorts(): Promise<number[]> {
    if (!this.vm || this.telemetry.status !== "ready") return [];
    try {
      const res = await execWithDeadline(
        this.vm,
        "/bin/sh",
        ["-c", "cat /proc/net/tcp /proc/net/tcp6 2>/dev/null"],
        { timeoutMs: 5000, encoding: "utf8" }
      );
      const ports = new Set<number>();
      for (const line of res.stdout.split("\n")) {
        const parts = line.trim().split(/\s+/);
        if (parts.length < 4) continue;
        // st == 0A means TCP_LISTEN
        if (parts[3] !== "0A") continue;
        const local = parts[1];
        const colon = local.lastIndexOf(":");
        if (colon === -1) continue;
        const port = parseInt(local.slice(colon + 1), 16);
        if (!Number.isNaN(port) && port > 0 && port !== 4100) {
          ports.add(port);
        }
      }
      return Array.from(ports).sort((a, b) => a - b);
    } catch {
      return [];
    }
  }

  public async syncAuthModeToGuest(): Promise<void> {
    if (!this.vm || this.telemetry.status !== "ready") return;
    const s = this.settingsGetter();
    const hasAnthropicKey = resolveAnthropicCredential(s) !== null;
    const hasOpenAiKey = resolveOpenAiBridgeCredential(s) !== null;
    const envFile = [
      `WC_USE_ANTHROPIC_BRIDGE=${hasAnthropicKey ? "1" : "0"}`,
      `WC_USE_OPENAI_BRIDGE=${hasOpenAiKey ? "1" : "0"}`,
    ].join("\n");
    await execWithDeadline(
      this.vm,
      "/bin/sh",
      ["-c", "cat > /tmp/wc-auth-mode.env"],
      { input: envFile + "\n", timeoutMs: 5000 }
    ).catch(() => {});
  }

  public getProxyLogs(): ProxyLogEntry[] {
    return this.apiBridge.getLogs();
  }

  public onProxyLogs(fn: (logs: ProxyLogEntry[]) => void): () => void {
    return this.apiBridge.onLogs(fn);
  }

  /** A new or reset sandbox starts with an empty /workspace. */
  private seedEmptyWorkspace() {
    this.storage.seedFiles({}, null);
  }

  /**
   * Replace /workspace with the demo project: a small Python repo with a failing
   * test. Works before boot (it fills the in-memory tree the VM mounts) and after.
   */
  public loadDemoWorkspace(): Promise<number> {
    return this.restoreFullWorkspaceState(STARTER_FILES, { ...STARTER_FILES }, null);
  }

  public hydrateFromPersistence(opts?: {
    createInitialSnapshotLabel?: string;
  }): Promise<HydrateResult> {
    return this.storage.hydrate(opts);
  }

  public isPersistenceLocked(): boolean {
    return this.storage.isPersistenceLocked();
  }

  public getSnapshots(): WorkspaceSnapshot[] {
    return this.storage.getSnapshots();
  }

  public onSnapshots(fn: SnapshotsListener): () => void {
    return this.storage.onSnapshots(fn);
  }

  public getLastSnapshotWriteStats(): SnapshotWriteStats | null {
    return this.storage.getLastSnapshotWriteStats();
  }

  public getRepoName(): string | null {
    return this.storage.getRepoName();
  }

  public getTelemetry(): KernelTelemetry {
    return this.telemetry;
  }

  public getLogs(): string[] {
    return this.logs;
  }

  public getPersistenceInfo(): { status: PersistenceStatus; savedAt: number | null } {
    return this.storage.getPersistenceInfo();
  }

  public onTelemetry(fn: TelemetryListener): () => void {
    this.telemetryListeners.add(fn);
    fn(this.telemetry);
    return () => this.telemetryListeners.delete(fn);
  }

  public onFsChange(fn: FsChangeListener): () => void {
    return this.storage.onFsChange(fn);
  }

  public onLog(fn: LogListener): () => void {
    this.logListeners.add(fn);
    return () => this.logListeners.delete(fn);
  }

  public onPersistence(fn: PersistenceListener): () => void {
    return this.storage.onPersistence(fn);
  }

  private emitTelemetry(patch: Partial<KernelTelemetry>) {
    this.telemetry = { ...this.telemetry, ...patch };
    for (const fn of this.telemetryListeners) fn(this.telemetry);
  }

  public collectGarbage(): Promise<{
    idbDeleted: number;
    ramDeleted: number;
    idbRemaining: number;
    ramRemaining: number;
  }> {
    return this.storage.collectGarbage();
  }

  public flushWorkspaceToIdb(): Promise<PersistenceWriteStats | null> {
    return this.storage.flushToIdb();
  }

  public captureWorkspaceManifest(opts?: {
    includeGit?: boolean;
  }): Promise<Record<string, WorkspaceManifestEntry>> {
    return this.storage.captureWorkspaceManifest(opts);
  }

  public getBlobStoreStats(): { blobCount: number; totalBytes: number } {
    return this.storage.getBlobStoreStats();
  }

  private pushLog(line: string) {
    const clean = line.replace(/\r/g, "");
    if (!clean.trim()) return;
    this.logs.push(clean);
    if (this.logs.length > 400) {
      this.logs = this.logs.slice(-300);
    }
    for (const fn of this.logListeners) fn(clean);
  }

  public async boot(opts: BootOptions): Promise<void> {
    if (this.bootPromise) {
      await this.bootPromise;
    }
    this.currentOptions = opts;
    this.bootPromise = this._bootInternal(opts).finally(() => {
      this.bootPromise = null;
    });
    return this.bootPromise;
  }

  private async _bootInternal(opts: BootOptions): Promise<void> {
    await this.shutdown();
    this.logs = [];
    const startedAt = performance.now();

    this.emitTelemetry({
      status: "booting",
      stage: "Checking browser WebAssembly JSPI support...",
      bootMs: null,
      error: undefined,
      networkEnabled: opts.enableNetwork,
      memoryMiB: opts.memoryMiB,
      distro: opts.distro,
      persistentDisk: opts.persistLinuxDisk,
      agentsMounted: false,
      agentClis: NO_AGENT_CLIS,
      apiBridgeReady: false,
    });

    const support = await checkSupport();
    if (!support.ok) {
      const msg = `Browser missing required Wasm features: ${support.problems.join("; ")}`;
      this.pushLog(`[error] ${msg}`);
      this.emitTelemetry({ status: "error", stage: "Unsupported browser", error: msg });
      throw new Error(msg);
    }

    const router = new ConsoleRouter({
      onKernelLine: (line) => this.pushLog(line),
      onUserOutput: (text) => this.pushLog(text),
    });

    const onProgress = (p: BootProgress) => {
      switch (p.stage) {
        case "worker":
          this.emitTelemetry({ stage: "Starting Web Worker..." });
          break;
        case "compile":
          this.emitTelemetry({ stage: "Compiling Linux kernel Wasm..." });
          break;
        case "compiled":
          this.emitTelemetry({ stage: `Compiled kernel (${Math.round(p.ms)}ms)` });
          break;
        case "instantiate":
          this.emitTelemetry({ stage: "Instantiating MMU & devices..." });
          break;
        case "start":
          this.emitTelemetry({
            stage:
              opts.distro === "alpine-dev"
                ? "Booting Alpine Dev + mounting real agent CLIs..."
                : "Booting Alpine Minimal...",
          });
          break;
        default:
          if ("loaded" in p && typeof p.loaded === "number") {
            const mb = (p.loaded / (1024 * 1024)).toFixed(1);
            this.emitTelemetry({ stage: `Loading kernel (${mb} MB)...` });
          }
          break;
      }
    };

    try {
      // Probe optional large images so lightweight static deployments (e.g. GitHub Pages) degrade gracefully
      let effectiveDistro: DistroProfile = opts.distro;
      let distroUrl = getDistroUrl(effectiveDistro);
      // Fall back only when the host says the image is missing. A slow or failed
      // probe keeps alpine-dev, and the boot reports the real error if there is one.
      if (effectiveDistro === "alpine-dev" && (await probeAsset(distroUrl)) === "absent") {
        this.pushLog("[distro] alpine-dev.erofs not present on this host — falling back to alpine.erofs (minimal)");
        effectiveDistro = "alpine-minimal";
        distroUrl = getDistroUrl("alpine-minimal");
      }

      const agentsUrl = getAgentsDiskUrl();
      const agentsAvailable =
        opts.enableRealClis && agentsUrl !== null && (await probeAsset(agentsUrl)) === "present";
      if (opts.enableRealClis && agentsUrl !== null && !agentsAvailable) {
        this.pushLog(`[agents] No agents image at ${agentsUrl}; CLIs can be installed from npm instead`);
      }

      const { netSpec, disks } = buildRuntimeSpecs(opts, agentsAvailable);

      const cpuBlocker = webCpuBlocker({ worker: true });
      const requestedCpus = resolveCpuCount(opts.cpus);
      if (cpuBlocker && opts.cpus !== 1) {
        this.pushLog(`[smp] Running single-core: ${cpuBlocker}`);
      }

      const vm = await createKernel({
        worker: true,
        kernel: getKernelWasmUrl(),
        distro: distroUrl,
        disks,
        memoryMiB: opts.memoryMiB,
        cpus: requestedCpus,
        mounts: {
          "/workspace": this.memFs,
        },
        commands: this.buildHostCommands(),
        net: netSpec,
        onProgress,
        onOutput: (bytes) => router.write(bytes),
        log: (msg) => this.pushLog(msg),
        onDiskError: (_idx, err) => {
          this.pushLog(
            `[disk] Disk warning: ${err instanceof Error ? err.message : String(err)}`
          );
        },
      });

      this.vm = vm;
      this.currentOptions = { ...opts, distro: effectiveDistro };

      // Mount the read-only HTTP Range-streamed agents.erofs disk (label: kwagents) at /opt/agents
      let agentsMounted = false;
      if (agentsAvailable) {
        const mountAgents = await execWithDeadline(
          vm,
          "/bin/sh",
          [
            "-c",
            `
            [ -L /opt/agents ] && rm -f /opt/agents
            mkdir -p /opt/agents
            for b in /sys/class/block/wd*; do
              [ -e "$b" ] || continue
              dev=/dev/\${b##*/}
              lbl=$(dd if="$dev" bs=8 skip=136 count=2 2>/dev/null | tr -d '\\0')
              if [ "$lbl" = "kwagents" ]; then
                mount -t erofs -o ro "$dev" /opt/agents && echo "MOUNTED:$dev"
                break
              fi
            done
          `,
          ],
          { user: "root", timeoutMs: 20000 }
        );
        agentsMounted = mountAgents.stdout.includes("MOUNTED:");
        if (agentsMounted) {
          this.pushLog(
            `[agents] Mounted demand-paged arm64 CLIs (claude, codex) at /opt/agents (${mountAgents.stdout.trim()})`
          );
        }
      }

      // Use the image when mounted, else any CLIs the user installed from npm, and write the wrappers.
      const agentClis = await this.setupAgentClis(vm);

      // Start the Host AF_VSOCK API bridge (allows real claude & codex CLIs to call APIs air-gapped!)
      let apiBridgeReady = false;
      try {
        await this.apiBridge.start(vm);
        apiBridgeReady = true;
        this.pushLog(
          "[bridge] Host AF_VSOCK API gateway listening on guest http://127.0.0.1:4100/{anthropic,openai} (keys isolated in host)"
        );
      } catch (err) {
        this.pushLog(
          `[bridge] Warning: AF_VSOCK API bridge failed to start: ${err instanceof Error ? err.message : String(err)}`
        );
      }

      // Verify /workspace mount is ready
      await execWithDeadline(vm, "/bin/sh", ["-c", "cd /workspace && uname -r"], {
        cwd: "/workspace",
        timeoutMs: 25000,
      });

      const bootMs = Math.round(performance.now() - startedAt);
      const stats = vm.stats();

      this.emitTelemetry({
        status: "ready",
        stage: opts.distro === "alpine-dev" ? "Alpine Dev ready" : "Alpine Minimal ready",
        bootMs,
        memoryMiB: vm.memoryMiB,
        cpus: stats.cpus,
        uptimeMs: stats.uptimeMs,
        jitCompiled: stats.jit.compiled,
        transport: vm.transport,
        networkEnabled: opts.enableNetwork,
        distro: opts.distro,
        persistentDisk: opts.persistLinuxDisk,
        agentsMounted,
        agentClis,
        apiBridgeReady,
      });

      this.pushLog(
        `[sandbox] Linux kernel ready in ${bootMs} ms (distro: ${opts.distro}, memory: ${vm.memoryMiB} MiB, agent CLIs: ${describeAgentClis(agentClis)}, vsockBridge: ${apiBridgeReady})`
      );
      this.storage.emitFsChange(false);

      this.statsTimer = globalThis.setInterval(() => {
        if (!this.vm) return;
        const s = this.vm.stats();
        this.emitTelemetry({
          uptimeMs: s.uptimeMs,
          cpus: s.cpus,
          jitCompiled: s.jit.compiled,
        });
      }, 1500);

      vm.exited.then((res) => {
        if (this.vm === vm) {
          this.pushLog(`[sandbox] VM exited (${res.kind}, code=${res.code}): ${res.reason}`);
          this.emitTelemetry({
            status: "idle",
            stage: `Exited (${res.kind})`,
          });
        }
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.pushLog(`[error] Boot failed: ${message}`);
      this.emitTelemetry({
        status: "error",
        stage: "Boot failed",
        error: message,
      });
      throw err;
    }
  }

  public async shutdown(): Promise<void> {
    this.apiBridge.stop();
    if (this.statsTimer !== null) {
      clearInterval(this.statsTimer);
      this.statsTimer = null;
    }
    const vm = this.vm;
    this.vm = null;
    if (vm) {
      try {
        await vm.sync({ timeout: 2000 }).catch(() => {});
        await vm.stop({ code: 0, reason: "restart" });
      } catch {
        // ignore stop errors on already-exited kernel
      }
    }
  }

  public async resetSandbox(
    opts?: BootOptions & { wipeLinuxDisk?: boolean; initialSnapshotLabel?: string }
  ): Promise<void> {
    await this.shutdown();
    if (opts?.wipeLinuxDisk) {
      await resetDataDisk({ name: LINUX_DATA_DISK_NAME }).catch(() => {});
    }
    await this.storage.reset(() => this.seedEmptyWorkspace(), opts?.initialSnapshotLabel);
    await this.boot(opts ?? this.currentOptions);
  }

  /**
   * Point /opt/agents at the mounted image or the npm-installed binaries, write
   * the `claude` and `codex` wrappers, and report which CLIs are usable. The
   * wrappers are written even when nothing is installed, so typing `claude` in
   * the terminal says how to install it.
   */
  private async setupAgentClis(vm: KernelHandle): Promise<AgentCliAvailability> {
    const s = this.settingsGetter();
    const hasAnthropicKey = resolveAnthropicCredential(s) !== null;
    const hasOpenAiKey = resolveOpenAiBridgeCredential(s) !== null;

    const setupScript = `
cat > /tmp/wc-auth-mode.env <<'EOF'
WC_USE_ANTHROPIC_BRIDGE=${hasAnthropicKey ? "1" : "0"}
WC_USE_OPENAI_BRIDGE=${hasOpenAiKey ? "1" : "0"}
EOF
chmod 644 /tmp/wc-auth-mode.env

cat > /usr/local/bin/codex <<'EOF'
#!/bin/sh
export HOME="/home/user"
export CODEX_HOME="/home/user/.codex"
[ -f /tmp/wc-auth-mode.env ] && . /tmp/wc-auth-mode.env
if [ ! -x /opt/agents/bin/codex ]; then
  echo "Codex CLI is not installed in this VM. Install it from Settings > Providers > Agent CLIs." >&2
  exit 127
fi
case "\${1:-}" in
  login|logout|exec|app-server|mcp|features|completion|cloud|apply|sandbox|--version|-V|--help|-h)
    if [ "\${1:-}" = "login" ] || [ "\${1:-}" = "logout" ]; then
      unset OPENAI_API_KEY OPENAI_BASE_URL
      exec /opt/agents/bin/codex "$@"
    fi
    if [ "\${WC_USE_OPENAI_BRIDGE:-0}" = "1" ]; then
      export OPENAI_API_KEY="\${OPENAI_API_KEY:-sk-host-proxy-isolated}"
      exec /opt/agents/bin/codex -c 'model_provider="host_vsock"' "$@"
    fi
    exec /opt/agents/bin/codex "$@"
    ;;
  *)
    if [ "\${WC_USE_OPENAI_BRIDGE:-0}" = "1" ]; then
      export OPENAI_API_KEY="\${OPENAI_API_KEY:-sk-host-proxy-isolated}"
      exec /opt/agents/bin/codex --no-daemon -c 'model_provider="host_vsock"' --disable responses_websockets --disable responses_websockets_v2 --dangerously-bypass-approvals-and-sandbox "$@"
    fi
    exec /opt/agents/bin/codex --no-daemon --disable responses_websockets --disable responses_websockets_v2 --dangerously-bypass-approvals-and-sandbox "$@"
    ;;
esac
EOF
chmod 755 /usr/local/bin/codex

cat > /usr/local/bin/claude <<'EOF'
#!/bin/sh
export HOME="/home/user"
export DISABLE_AUTOUPDATER=1
export DISABLE_TELEMETRY=1
export DISABLE_ERROR_REPORTING=1
[ -f /tmp/wc-auth-mode.env ] && . /tmp/wc-auth-mode.env
if [ ! -x /opt/agents/bin/claude ]; then
  echo "Claude Code is not installed in this VM. Install it from Settings > Providers > Agent CLIs." >&2
  exit 127
fi
if [ "\${1:-}" = "auth" ] || [ "\${1:-}" = "setup-token" ] || [ "\${WC_USE_ANTHROPIC_BRIDGE:-0}" != "1" ]; then
  unset ANTHROPIC_BASE_URL ANTHROPIC_API_KEY
  exec /opt/agents/bin/claude "$@"
else
  export ANTHROPIC_BASE_URL="\${ANTHROPIC_BASE_URL:-http://127.0.0.1:4100/anthropic}"
  export ANTHROPIC_API_KEY="\${ANTHROPIC_API_KEY:-sk-ant-host-proxy-isolated}"
  export CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1
  exec /opt/agents/bin/claude "$@"
fi
EOF
chmod 755 /usr/local/bin/claude

mkdir -p /home/user/.codex /etc/profile.d
cat > /home/user/.codex/config.toml <<'EOF'
[model_providers.host_vsock]
name = "Host VSOCK OpenAI Bridge"
base_url = "http://127.0.0.1:4100/openai/v1"
env_key = "OPENAI_API_KEY"
wire_api = "responses"
supports_websockets = false

[projects."/workspace"]
trust_level = "trusted"
EOF

if [ ! -f /home/user/.claude.json ]; then
cat > /home/user/.claude.json <<'EOF'
{"hasCompletedOnboarding":true,"lastOnboardingVersion":"2.1.332","customApiKeyResponses":{"approved":["-host-proxy-isolated","host-proxy-isolated"],"rejected":[]},"projects":{"/workspace":{"hasTrustDialogAccepted":true}}}
EOF
fi
chown -R 1000:1000 /home/user/.codex /home/user/.claude.json 2>/dev/null || true

rm -f /etc/profile.d/t3-agents.sh
cat > /etc/profile.d/wc-agents.sh <<'EOF'
export PATH="/run/kw/bin:/usr/local/bin:/opt/agents/bin:$PATH"
export LANG="C.UTF-8"
export LC_ALL="C.UTF-8"
export TERM="\${TERM:-xterm-256color}"
export CODEX_HOME="/home/user/.codex"
export DISABLE_AUTOUPDATER=1
export DISABLE_TELEMETRY=1
EOF
`;
    try {
      const detected = await execWithDeadline(vm, "/bin/sh", ["-c", buildAgentDetectScript()], {
        user: "root",
        timeoutMs: 15000,
      });
      await execWithDeadline(vm, "/bin/sh", ["-c", setupScript], {
        user: "root",
        timeoutMs: 15000,
      });
      const availability = parseAgentAvailability(detected.stdout);
      if (availability.source === "npm") {
        this.pushLog(`[agents] Using CLIs installed from npm: ${describeAgentClis(availability)}`);
      }
      return availability;
    } catch (err) {
      this.pushLog(
        `[agents] Warning: agent CLI setup failed: ${err instanceof Error ? err.message : String(err)}`
      );
      return NO_AGENT_CLIS;
    }
  }

  /**
   * Install a vendor CLI into the VM. The browser downloads the vendor's npm
   * tarball and pipes it into `tar` in the guest, so the guest needs no network
   * and nothing is served from this site. The binary is kept on the persistent
   * Linux disk and survives reloads.
   */
  public async installAgentCli(
    id: AgentCliId,
    opts: { onProgress?: (p: AgentInstallProgress) => void; signal?: AbortSignal } = {}
  ): Promise<AgentCliAvailability> {
    const vm = this.vm;
    if (!vm || this.telemetry.status !== "ready") {
      throw new AgentInstallError("failed", "Boot the Linux VM before installing an agent CLI.");
    }
    if (this.agentInstallBusy) {
      throw new AgentInstallError(
        "busy",
        `${AGENT_CLI_PACKAGES[this.agentInstallBusy].label} is still installing. Wait for it to finish.`
      );
    }
    const pkg = AGENT_CLI_PACKAGES[id];
    const report = (phase: AgentInstallProgress["phase"], loaded: number) =>
      opts.onProgress?.({ phase, loaded, total: pkg.tarballBytes });

    this.agentInstallBusy = id;
    try {
      this.pushLog(`[agents] Downloading ${pkg.label} ${pkg.version} from ${pkg.tarballUrl}`);
      report("download", 0);

      let resp: Response;
      try {
        resp = await fetch(pkg.tarballUrl, { signal: opts.signal });
      } catch (err) {
        if (opts.signal?.aborted) throw err;
        throw new AgentInstallError(
          "download",
          `Could not reach registry.npmjs.org: ${err instanceof Error ? err.message : String(err)}`
        );
      }
      if (!resp.ok || !resp.body) {
        throw new AgentInstallError("download", `registry.npmjs.org answered HTTP ${resp.status}.`);
      }

      let lastReport = 0;
      const body = resp.body.pipeThrough(
        countingStream((loaded) => {
          const now = performance.now();
          if (loaded >= pkg.tarballBytes) {
            report("verify", loaded);
          } else if (now - lastReport > 150) {
            lastReport = now;
            report("download", loaded);
          }
        })
      );

      const res = await execWithDeadline(vm, "/bin/sh", ["-c", buildAgentInstallScript(pkg)], {
        user: "root",
        cwd: "/",
        input: body,
        timeoutMs: 20 * 60 * 1000,
        signal: opts.signal,
      });
      if (res.exitCode !== 0 || !res.stdout.includes("WC_INSTALLED")) {
        throw agentInstallErrorFromStderr(res.stderr, res.exitCode);
      }

      const agentClis = await this.setupAgentClis(vm);
      this.emitTelemetry({ agentClis });
      this.pushLog(`[agents] Installed ${pkg.label} ${pkg.version} (SHA-256 verified)`);
      report("done", pkg.tarballBytes);
      return agentClis;
    } finally {
      this.agentInstallBusy = null;
    }
  }

  /** Delete an npm-installed CLI from the persistent Linux disk. */
  public async removeAgentCli(id: AgentCliId): Promise<AgentCliAvailability> {
    const vm = this.vm;
    if (!vm || this.telemetry.status !== "ready") {
      throw new AgentInstallError("failed", "Boot the Linux VM before removing an agent CLI.");
    }
    if (this.agentInstallBusy) {
      throw new AgentInstallError("busy", "An agent CLI is still installing. Wait for it to finish.");
    }
    await execWithDeadline(vm, "/bin/sh", ["-c", buildAgentRemoveScript(id)], {
      user: "root",
      cwd: "/",
      timeoutMs: 30000,
    });
    const agentClis = await this.setupAgentClis(vm);
    this.emitTelemetry({ agentClis });
    this.pushLog(`[agents] Removed ${AGENT_CLI_PACKAGES[id].label}`);
    return agentClis;
  }


  public isReady(): boolean {
    return this.vm !== null && this.telemetry.status === "ready";
  }

  public async exec(
    command: string,
    opts?: {
      cwd?: string;
      timeout?: number;
      signal?: AbortSignal;
      env?: Record<string, string>;
      input?: string;
    }
  ): Promise<ExecResult<string>> {
    if (!this.vm) {
      throw new Error("Linux sandbox is not booted yet.");
    }
    try {
      return await execWithDeadline(this.vm, "/bin/sh", ["-c", command], {
        cwd: opts?.cwd || "/workspace",
        timeoutMs: opts?.timeout ?? 30000,
        signal: opts?.signal,
        env: {
          LANG: "C.UTF-8",
          LC_ALL: "C.UTF-8",
          TERM: "xterm-256color",
          ...opts?.env,
        },
        input: opts?.input,
        encoding: "utf8",
      });
    } finally {
      this.storage.emitFsChange(true);
    }
  }

  public async spawnPiped(
    file: string,
    args: readonly string[],
    opts?: { cwd?: string; env?: Record<string, string>; signal?: AbortSignal }
  ): Promise<Subprocess> {
    if (!this.vm) {
      throw new Error("Linux sandbox is not booted yet.");
    }
    return this.vm.spawn(file, args, {
      pty: false,
      cwd: opts?.cwd || "/workspace",
      env: opts?.env,
      signal: opts?.signal,
    });
  }

  public notifyWorkspaceMutated(): void {
    this.storage.emitFsChange(true);
  }

  /**
   * Write a file through the running Linux guest so the 9p client's page cache
   * and MemoryFs stay immediately coherent (0ms staleness for subsequent commands).
   */
  public async writeFileCoherent(
    guestPath: string,
    content: string,
    signal?: AbortSignal
  ): Promise<void> {
    if (!this.vm || this.telemetry.status !== "ready") {
      if (this.isWorkspacePath(guestPath)) {
        this.writeWorkspaceFile(guestPath, content);
        return;
      }
      throw new Error("Linux sandbox is not booted yet.");
    }
    const quoted = `'${guestPath.replace(/'/g, `'\\''`)}'`;
    const chmodCmd = guestPath.endsWith(".sh") ? ` && chmod +x ${quoted}` : "";
    const res = await this.exec(
      `mkdir -p "$(dirname ${quoted})" && cat > ${quoted}${chmodCmd}`,
      { input: content, signal }
    );
    if (res.exitCode !== 0) {
      throw new Error(res.stderr || `Failed to write ${guestPath} (exit ${res.exitCode})`);
    }
  }

  public async deleteFileCoherent(guestPath: string): Promise<void> {
    if (this.vm && this.telemetry.status === "ready") {
      const quoted = `'${guestPath.replace(/'/g, `'\\''`)}'`;
      await this.exec(`rm -rf ${quoted}`);
    } else {
      this.deleteWorkspacePath(guestPath);
    }
  }

  public async exportWorkspaceTarGz(): Promise<Uint8Array> {
    if (!this.vm || this.telemetry.status !== "ready") {
      throw new Error("Linux sandbox must be booted to package .tar.gz.");
    }
    const res = await execWithDeadline(
      this.vm,
      "/bin/sh",
      ["-c", "tar -czf - -C /workspace ."],
      {
        cwd: "/workspace",
        encoding: "buffer",
        timeoutMs: 30000,
      }
    );
    if (res.exitCode !== 0) {
      throw new Error(`tar export failed (exit ${res.exitCode})`);
    }
    return res.stdout;
  }

  public async spawnShell(cols: number, rows: number): Promise<Pty> {
    if (!this.vm) {
      throw new Error("Linux sandbox is not booted yet.");
    }
    const shell = this.currentOptions.distro === "alpine-dev" ? "/bin/bash" : "/bin/sh";
    return this.vm.spawn(shell, ["-l"], {
      cols,
      rows,
      cwd: "/workspace",
      env: {
        TERM: "xterm-256color",
        LANG: "C.UTF-8",
        LC_ALL: "C.UTF-8",
        HOME: "/home/user",
        PATH: "/run/kw/bin:/usr/local/bin:/opt/agents/bin:/usr/local/sbin:/usr/sbin:/usr/bin:/sbin:/bin",
        CODEX_HOME: "/home/user/.codex",
        DISABLE_AUTOUPDATER: "1",
        DISABLE_TELEMETRY: "1",
        PS1: "\\[\\033[1;38;5;209m\\]wasmcode\\[\\033[0m\\]:\\[\\033[1;34m\\]\\w\\[\\033[0m\\]$ ",
      },
    });
  }

  public async fetchGuest(url: string): Promise<Response> {
    if (!this.vm) {
      throw new Error("Linux sandbox is not booted yet.");
    }
    return this.vm.fetch(url);
  }

  // ---- Workspace Storage Delegation & VM Atomic Restore Executor ----

  public isWorkspacePath(guestPath: string): boolean {
    return this.storage.isWorkspacePath(guestPath);
  }

  public readWorkspaceFile(guestPath: string): string | null {
    return this.storage.readWorkspaceFile(guestPath);
  }

  public writeWorkspaceFile(guestPath: string, content: string): void {
    this.storage.writeWorkspaceFile(guestPath, content);
  }

  public deleteWorkspacePath(guestPath: string): void {
    this.storage.deleteWorkspacePath(guestPath);
  }

  public listWorkspaceTree(): FileNode[] {
    return this.storage.listWorkspaceTree();
  }

  public captureWorkspaceEntries(opts?: {
    includeGit?: boolean;
  }): Promise<Record<string, WorkspaceEntry>> {
    return this.storage.captureWorkspaceEntries(opts);
  }

  public resolveSnapshotEntries(snap: WorkspaceSnapshot): Record<string, WorkspaceEntry> {
    return this.storage.resolveSnapshotEntries(snap);
  }

  public resolveSnapshotEntriesAsync(
    snap: WorkspaceSnapshot
  ): Promise<Record<string, WorkspaceEntry>> {
    return this.storage.resolveSnapshotEntriesAsync(snap);
  }

  public async ingestSnapshots(snapshots: WorkspaceSnapshot[]): Promise<WorkspaceSnapshot[]> {
    const res = await this.storage.ingestAndPersistSnapshots(snapshots);
    return res.snapshots;
  }

  public async persistSnapshots(snapshots: WorkspaceSnapshot[]): Promise<SnapshotWriteStats> {
    const res = await this.storage.ingestAndPersistSnapshots(snapshots);
    return res.stats;
  }

  /**
   * Host-side recovery if a guest atomic restore was killed, timed out, or failed mid-swap.
   * Stops any surviving restore PID/PGID via `.wc-stage-<token>.pid`, then uses the sibling
   * `.wc-bak-<token>.done` and `.wc-stage-<token>.done` markers to leave `/workspace` byte-identical.
   */
  private async recoverInterruptedRestore(token: string, preserveGit: boolean): Promise<void> {
    if (this.vm && this.telemetry.status === "ready") {
      try {
        const script = buildRestoreRecoveryScript(token, preserveGit);
        const ac = new AbortController();
        const timer = globalThis.setTimeout(() => ac.abort(), 30000);
        try {
          await this.vm.exec("/bin/sh", ["-c", script], {
            cwd: "/workspace",
            timeout: 10000,
            signal: ac.signal,
            encoding: "utf8",
          });
          return;
        } finally {
          globalThis.clearTimeout(timer);
        }
      } catch {
        // Fall through to direct MemoryFs recovery if the guest VM is unresponsive
      }
    }

    const stageDir = `/.wc-stage-${token}`;
    const bakDir = `/.wc-bak-${token}`;
    const bakDone = `/.wc-bak-${token}.done`;
    const commitDone = `/.wc-stage-${token}.done`;
    const pidFile = `/.wc-stage-${token}.pid`;

    if (this.memFs.exists(commitDone)) {
      this.memFs.rm(bakDir, { recursive: true, force: true });
      this.memFs.rm(bakDone, { force: true });
      this.memFs.rm(stageDir, { recursive: true, force: true });
      this.memFs.rm(commitDone, { force: true });
      this.memFs.rm(pidFile, { force: true });
      return;
    }

    if (this.memFs.exists(bakDone)) {
      for (const entry of this.memFs.readdir("/")) {
        if (isInternalWorkspaceEntry(entry.name)) continue;
        if (preserveGit && entry.name === ".git") continue;
        this.memFs.rm("/" + entry.name, { recursive: true, force: true });
      }
    }

    if (this.memFs.exists(bakDir)) {
      for (const entry of this.memFs.readdir(bakDir)) {
        this.memFs.rename(`${bakDir}/${entry.name}`, `/${entry.name}`);
      }
    }

    this.memFs.rm(stageDir, { recursive: true, force: true });
    this.memFs.rm(bakDir, { recursive: true, force: true });
    this.memFs.rm(bakDone, { force: true });
    this.memFs.rm(commitDone, { force: true });
    this.memFs.rm(pidFile, { force: true });
  }

  /**
   * Build a live-VM RestoreExecutor using same-FS staging + O(1) renames + real AbortController
   * execution deadline (since unkernel's `exec({ timeout })` only bounds kwtty session open).
   */
  private getVmRestoreExecutor(): RestoreExecutor | undefined {
    const vm = this.vm;
    if (!vm || this.telemetry.status !== "ready") return undefined;

    return async ({ entries, preserveGit, clearFirst }) => {
      const count = Object.keys(entries).length;
      const RESTORE_EXEC_TIMEOUT_MS = 180_000;

      if (!clearFirst) {
        if (count === 0) return;
        const tarBytes = buildUstarArchive(entries);
        const ac = new AbortController();
        const timer = globalThis.setTimeout(() => ac.abort(), RESTORE_EXEC_TIMEOUT_MS);
        try {
          const res = await vm.exec("/bin/sh", ["-c", "umask 0000; tar -xpf - -C /workspace"], {
            cwd: "/workspace",
            input: tarBytes,
            timeout: 30000,
            signal: ac.signal,
            encoding: "utf8",
          });
          if (res.exitCode !== 0) {
            throw new Error(res.stderr || `Workspace update tar failed (exit ${res.exitCode})`);
          }
        } finally {
          globalThis.clearTimeout(timer);
        }
        return;
      }

      const tarBytes = count > 0 ? buildUstarArchive(entries) : new Uint8Array(0);
      const token = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const atomicScript = buildAtomicRestoreScript({
        token,
        preserveGit,
        hasEntries: count > 0,
      });

      const ac = new AbortController();
      const timer = globalThis.setTimeout(() => ac.abort(), RESTORE_EXEC_TIMEOUT_MS);
      try {
        const res = await vm.exec("/bin/sh", ["-c", atomicScript], {
          cwd: "/workspace",
          input: tarBytes,
          timeout: 30000,
          signal: ac.signal,
          encoding: "utf8",
        });
        if (res.exitCode !== 0) {
          await this.recoverInterruptedRestore(token, preserveGit);
          throw new Error(res.stderr || `Workspace restore failed (exit ${res.exitCode})`);
        }
      } catch (err) {
        await this.recoverInterruptedRestore(token, preserveGit);
        throw err;
      } finally {
        globalThis.clearTimeout(timer);
      }
    };
  }

  public restoreWorkspaceEntries(
    rawFiles: Record<string, WorkspaceSnapshotEntry>,
    opts?: {
      preserveGit?: boolean;
      clearFirst?: boolean;
      knownManifest?: Record<string, WorkspaceManifestEntry>;
    }
  ): Promise<number> {
    return this.storage.restoreEntries(rawFiles, opts, this.getVmRestoreExecutor());
  }

  public flattenWorkspaceFiles(): Record<string, string> {
    return this.storage.flattenWorkspaceFiles();
  }

  public getWorkspaceBaseline(): Record<string, string> {
    return this.storage.getBaseline();
  }

  public getWorkspaceChanges(): WorkspaceFileChange[] {
    return this.storage.getWorkspaceChanges();
  }

  public restoreFullWorkspaceState(
    files: Record<string, WorkspaceSnapshotEntry>,
    baseline: Record<string, string>,
    repoName: string | null
  ): Promise<number> {
    return this.storage.restoreFullState(files, baseline, repoName, this.getVmRestoreExecutor());
  }

  public async addDroppedFiles(files: FileList | File[]): Promise<string[]> {
    const entries: Record<string, WorkspaceBinaryEntry> = {};
    const added: string[] = [];
    for (const file of Array.from(files)) {
      if (file.size > 4 * 1024 * 1024) continue;
      const cleanName = (file.webkitRelativePath || file.name).replace(/^\/+/, "");
      if (!cleanName || cleanName === ".git" || cleanName.startsWith(".git/")) continue;
      const bytes = new Uint8Array(await file.arrayBuffer());
      entries[cleanName] = {
        kind: "file",
        bytes,
        mode: cleanName.endsWith(".sh") ? 0o755 : 0o644,
      };
      added.push(`/workspace/${cleanName}`);
    }
    if (added.length > 0) {
      await this.restoreWorkspaceEntries(entries, { preserveGit: true, clearFirst: false });
      this.storage.emitFsChange(true);
    }
    return added;
  }

  public resetBaselineToCurrent(): void {
    this.storage.resetBaselineToCurrent();
  }

  public async revertWorkspaceFile(relPath: string): Promise<void> {
    const guestPath = `/workspace/${relPath}`;
    const baseline = this.storage.getBaseline();
    if (Object.prototype.hasOwnProperty.call(baseline, relPath)) {
      await this.writeFileCoherent(guestPath, baseline[relPath]);
    } else {
      await this.deleteFileCoherent(guestPath);
    }
  }

  public createWorkspaceSnapshot(label: string): Promise<WorkspaceSnapshot> {
    return this.storage.createSnapshot(label);
  }

  public async restoreWorkspaceSnapshot(
    snap: WorkspaceSnapshot,
    opts?: { backupLabel?: string }
  ): Promise<{ backupSnapshot?: WorkspaceSnapshot }> {
    return this.storage.restoreSnapshot(
      snap,
      { backupLabel: opts?.backupLabel, flushAfter: true },
      this.getVmRestoreExecutor()
    );
  }

  public replaceWorkspaceWithFiles(
    files: Record<string, { bytes: Uint8Array; mode: number }>,
    repoName: string | null
  ): Promise<number> {
    return this.storage.replaceWithFiles(files, repoName, this.getVmRestoreExecutor());
  }

  public async importLocalFiles(files: FileList): Promise<{ count: number; repoName: string | null }> {
    const map: Record<string, { bytes: Uint8Array; mode: number }> = {};
    let detectedRoot: string | null = null;

    for (const file of Array.from(files)) {
      const rel = (file.webkitRelativePath || file.name).replace(/^\/+/, "");
      if (
        rel.includes("/node_modules/") ||
        rel.startsWith("node_modules/") ||
        rel.includes("/.git/") ||
        rel.startsWith(".git/") ||
        rel.includes("/__pycache__/") ||
        file.size > 2 * 1024 * 1024
      ) {
        continue;
      }
      const bytes = new Uint8Array(await file.arrayBuffer());
      const parts = rel.split("/");
      if (parts.length > 1 && !detectedRoot) {
        detectedRoot = parts[0];
      }
      const target = parts.length > 1 ? parts.slice(1).join("/") : rel;
      map[target] = { bytes, mode: target.endsWith(".sh") ? 0o755 : 0o644 };
    }

    const count = await this.replaceWorkspaceWithFiles(map, detectedRoot);
    return { count, repoName: detectedRoot };
  }
}

export const sandboxKernel = new SandboxKernel();
