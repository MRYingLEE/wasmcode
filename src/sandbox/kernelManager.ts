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
import { computeWorkspaceChanges } from "../agent/gitPatch";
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
  WorkspaceFileChange,
  WorkspaceSnapshot,
} from "../types";
import {
  clearPersistedWorkspace,
  loadPersistedWorkspace,
  savePersistedWorkspace,
  type PersistedFileEntry,
} from "./persistence";
import { STARTER_FILES } from "./starterFiles";

export const LINUX_DATA_DISK_NAME = "claude-code-linux";

export interface BootOptions {
  memoryMiB: number;
  cpus: CpuPreference;
  enableNetwork: boolean;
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
type FsChangeListener = () => void;
type LogListener = (line: string) => void;
type PersistenceListener = (s: PersistenceStatus, savedAt: number | null) => void;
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

function getAgentsDiskUrl(): string {
  const customAgents = (import.meta.env.VITE_AGENTS_DISK_URL as string | undefined)?.trim();
  if (customAgents) return customAgents;
  const customBase = (import.meta.env.VITE_DISTRO_BASE_URL as string | undefined)?.trim();
  if (customBase) return `${customBase.replace(/\/+$/, "")}/agents.erofs`;
  return resolvePublicUrl("distros/agents.erofs");
}

function getKernelWasmUrl(): string {
  return resolvePublicUrl("unkernel.wasm");
}

async function probeAssetAvailable(url: string): Promise<boolean> {
  try {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 3500);
    try {
      const resp = await fetch(url, { method: "HEAD", signal: controller.signal });
      return resp.ok;
    } finally {
      window.clearTimeout(timer);
    }
  } catch {
    return false;
  }
}

const textDecoder = new TextDecoder("utf-8", { fatal: false });
const textEncoder = new TextEncoder();

export class SandboxKernel {
  private vm: KernelHandle | null = null;
  private memFs: MemoryFs;
  private baseline: Record<string, string> = {};
  private repoName: string | null = null;
  private hydrated = false;

  private settingsGetter: () => AgentSettings = () => ({
    provider: "demo",
    apiKey: "",
    anthropicApiKey: "",
    openaiApiKey: "",
    model: "demo-scripted",
    baseUrl: "",
    permissionMode: "auto",
    enableNetwork: true,
    memoryMiB: 1024,
    cpus: "auto",
    distro: "alpine-dev",
    persistLinuxDisk: true,
    enableRealClis: true,
  });
  private apiBridge: HostVsockApiBridge;

  private telemetry: KernelTelemetry;
  private telemetryListeners = new Set<TelemetryListener>();
  private fsListeners = new Set<FsChangeListener>();
  private logListeners = new Set<LogListener>();
  private persistenceListeners = new Set<PersistenceListener>();
  private hostCmdListeners = new Set<HostCommandLogListener>();

  private hostCallbacks: HostBridgeCallbacks = {};
  private hostCommandLogs: HostCommandLog[] = [];
  private frozenSnapshot: { snapshot: KernelSnapshot; opts: BootOptions; info: FrozenVmInfo } | null = null;

  private persistenceStatus: PersistenceStatus = "idle";
  private lastSavedAt: number | null = null;
  private persistTimer: number | null = null;

  private logs: string[] = [];
  private statsTimer: number | null = null;
  private bootPromise: Promise<void> | null = null;
  private unsubFs: (() => void) | null = null;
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
    this.apiBridge = new HostVsockApiBridge(() => this.settingsGetter());
    this.seedStarterFiles();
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
      apiBridgeReady: false,
    };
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
    this.frozenSnapshot = { snapshot: snap, opts, info };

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
    const { snapshot, opts } = this.frozenSnapshot;
    const startedAt = performance.now();
    await this.shutdown();

    this.emitTelemetry({
      status: "booting",
      stage: "Resuming frozen Linux RAM snapshot...",
      error: undefined,
    });

    const netSpec: NetSpec | undefined = opts.enableNetwork
      ? {
          kind: "net",
          backend: {
            kind: "wisp",
            servers: [...DEFAULT_WISP_SERVERS],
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
    if (opts.enableRealClis && (await probeAssetAvailable(agentsUrl))) {
      disks.push({
        kind: "http",
        url: agentsUrl,
        readOnly: true,
        prefetch: false,
        optional: true,
      });
    }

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
      agentsMounted: opts.enableRealClis,
      apiBridgeReady,
    });

    this.pushLog(`[wasm-freeze] Resumed frozen Linux kernel in ${resumeMs}ms (zero cold boot!)`);

    this.statsTimer = window.setInterval(() => {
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
      const res = await this.vm.exec(
        "/bin/sh",
        ["-c", "cat /proc/net/tcp /proc/net/tcp6 2>/dev/null"],
        { timeout: 5000, encoding: "utf8" }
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
    const hasAnthropicKey = Boolean(
      s.anthropicApiKey.trim() || (s.provider === "anthropic" && s.apiKey.trim())
    );
    const hasOpenAiKey = Boolean(
      s.openaiApiKey.trim() ||
        ((s.provider === "openai" || s.provider === "openrouter" || s.provider === "custom") &&
          (s.apiKey.trim() || s.provider === "custom"))
    );
    const envFile = [
      `T3_USE_ANTHROPIC_BRIDGE=${hasAnthropicKey ? "1" : "0"}`,
      `T3_USE_OPENAI_BRIDGE=${hasOpenAiKey ? "1" : "0"}`,
    ].join("\n");
    await this.vm
      .exec("/bin/sh", ["-c", "cat > /tmp/t3-auth-mode.env"], { input: envFile + "\n", timeout: 5000 })
      .catch(() => {});
  }

  public getProxyLogs(): ProxyLogEntry[] {
    return this.apiBridge.getLogs();
  }

  public onProxyLogs(fn: (logs: ProxyLogEntry[]) => void): () => void {
    return this.apiBridge.onLogs(fn);
  }

  private seedStarterFiles() {
    this.clearMemFsOnly();
    for (const [relPath, content] of Object.entries(STARTER_FILES)) {
      const normalized = "/" + relPath.replace(/^\/+/, "");
      const mode = normalized.endsWith(".sh") ? 0o755 : 0o644;
      this.memFs.writeFile(normalized, content, { mode });
    }
    this.baseline = { ...STARTER_FILES };
    this.repoName = null;
  }

  private clearMemFsOnly() {
    for (const entry of this.memFs.readdir("/")) {
      this.memFs.rm("/" + entry.name, { recursive: true, force: true });
    }
  }

  public async hydrateFromPersistence(): Promise<{ restored: boolean; repoName: string | null }> {
    if (this.hydrated) {
      return { restored: false, repoName: this.repoName };
    }
    this.hydrated = true;

    const record = await loadPersistedWorkspace();
    if (!record || Object.keys(record.files).length === 0) {
      this.schedulePersist();
      return { restored: false, repoName: null };
    }

    this.clearMemFsOnly();
    for (const [relPath, entry] of Object.entries(record.files)) {
      const normalized = "/" + relPath.replace(/^\/+/, "");
      const bytes = entry.bytes instanceof Uint8Array ? entry.bytes : new Uint8Array(entry.bytes);
      this.memFs.writeFile(normalized, bytes, { mode: entry.mode || 0o644 });
    }
    this.baseline = { ...record.baseline };
    this.repoName = record.repoName ?? null;
    this.lastSavedAt = record.savedAt;
    this.emitPersistence("saved", record.savedAt);
    this.emitFsChange(false);
    return { restored: true, repoName: this.repoName };
  }

  public getRepoName(): string | null {
    return this.repoName;
  }

  public getTelemetry(): KernelTelemetry {
    return this.telemetry;
  }

  public getLogs(): string[] {
    return this.logs;
  }

  public getPersistenceInfo(): { status: PersistenceStatus; savedAt: number | null } {
    return { status: this.persistenceStatus, savedAt: this.lastSavedAt };
  }

  public onTelemetry(fn: TelemetryListener): () => void {
    this.telemetryListeners.add(fn);
    fn(this.telemetry);
    return () => this.telemetryListeners.delete(fn);
  }

  public onFsChange(fn: FsChangeListener): () => void {
    this.fsListeners.add(fn);
    return () => this.fsListeners.delete(fn);
  }

  public onLog(fn: LogListener): () => void {
    this.logListeners.add(fn);
    return () => this.logListeners.delete(fn);
  }

  public onPersistence(fn: PersistenceListener): () => void {
    this.persistenceListeners.add(fn);
    fn(this.persistenceStatus, this.lastSavedAt);
    return () => this.persistenceListeners.delete(fn);
  }

  private emitTelemetry(patch: Partial<KernelTelemetry>) {
    this.telemetry = { ...this.telemetry, ...patch };
    for (const fn of this.telemetryListeners) fn(this.telemetry);
  }

  private emitPersistence(status: PersistenceStatus, savedAt: number | null) {
    this.persistenceStatus = status;
    this.lastSavedAt = savedAt;
    for (const fn of this.persistenceListeners) fn(status, savedAt);
  }

  private emitFsChange(persist = true) {
    for (const fn of this.fsListeners) fn();
    if (persist) {
      this.schedulePersist();
    }
  }

  private schedulePersist() {
    if (this.persistTimer !== null) {
      window.clearTimeout(this.persistTimer);
    }
    this.emitPersistence("saving", this.lastSavedAt);
    this.persistTimer = window.setTimeout(() => {
      this.persistTimer = null;
      void this.flushWorkspaceToIdb();
    }, 280);
  }

  public async flushWorkspaceToIdb(): Promise<void> {
    try {
      const files = this.serializeAllWorkspaceFiles();
      const savedAt = Date.now();
      await savePersistedWorkspace({
        files,
        baseline: this.baseline,
        repoName: this.repoName,
        savedAt,
      });
      this.emitPersistence("saved", savedAt);
    } catch (err) {
      this.pushLog(
        `[storage] Failed to persist /workspace: ${err instanceof Error ? err.message : String(err)}`
      );
      this.emitPersistence("error", this.lastSavedAt);
    }
  }

  private serializeAllWorkspaceFiles(): Record<string, PersistedFileEntry> {
    const out: Record<string, PersistedFileEntry> = {};
    const walk = (memDir: string) => {
      for (const entry of this.memFs.readdir(memDir)) {
        const childMem = memDir === "/" ? `/${entry.name}` : `${memDir}/${entry.name}`;
        if (entry.type === "dir") {
          walk(childMem);
        } else if (entry.type === "file") {
          try {
            const bytes = this.memFs.readFile(childMem);
            const st = this.memFs.stat(childMem);
            out[childMem.slice(1)] = {
              bytes,
              mode: st?.mode ?? 0o644,
            };
          } catch {
            // skip unreadable entry
          }
        }
      }
    };
    walk("/");
    return out;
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
      apiBridgeReady: false,
    });

    const support = await checkSupport();
    if (!support.ok) {
      const msg = `Browser missing required Wasm features: ${support.problems.join("; ")}`;
      this.pushLog(`[error] ${msg}`);
      this.emitTelemetry({ status: "error", stage: "Unsupported browser", error: msg });
      throw new Error(msg);
    }

    if (this.unsubFs) {
      this.unsubFs();
      this.unsubFs = null;
    }
    this.unsubFs = this.memFs.onChange(() => {
      this.emitFsChange(true);
    });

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
      const netSpec: NetSpec | undefined = opts.enableNetwork
        ? {
            kind: "net",
            backend: {
              kind: "wisp",
              servers: [...DEFAULT_WISP_SERVERS],
            },
          }
        : undefined;

      // Probe optional large images so lightweight static deployments (e.g. GitHub Pages) degrade gracefully
      let effectiveDistro: DistroProfile = opts.distro;
      let distroUrl = getDistroUrl(effectiveDistro);
      if (effectiveDistro === "alpine-dev" && !(await probeAssetAvailable(distroUrl))) {
        this.pushLog("[distro] alpine-dev.erofs not present on this host — falling back to alpine.erofs (minimal)");
        effectiveDistro = "alpine-minimal";
        distroUrl = getDistroUrl("alpine-minimal");
      }

      const agentsUrl = getAgentsDiskUrl();
      const agentsAvailable = opts.enableRealClis && (await probeAssetAvailable(agentsUrl));
      if (opts.enableRealClis && !agentsAvailable) {
        this.pushLog(
          "[agents] agents.erofs not hosted on this static origin (set VITE_AGENTS_DISK_URL or run npm run build:agents-image locally)"
        );
      }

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
      if (agentsAvailable) {
        disks.push({
          kind: "http",
          url: agentsUrl,
          readOnly: true,
          prefetch: false,
          optional: true,
        });
      }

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
        const mountAgents = await vm.exec(
          "/bin/sh",
          [
            "-c",
            `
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
          { user: "root", timeout: 20000 }
        );
        agentsMounted = mountAgents.stdout.includes("MOUNTED:");
        if (agentsMounted) {
          // Install smart interactive wrappers supporting BOTH:
          //   1) Host-isolated API Key mode (via AF_VSOCK bridge on 127.0.0.1:4100)
          //   2) Direct OAuth Subscription mode (`claude auth login` / `codex login` over Wisp TLS)
          const s = this.settingsGetter();
          const hasAnthropicKey = Boolean(
            s.anthropicApiKey.trim() || (s.provider === "anthropic" && s.apiKey.trim())
          );
          const hasOpenAiKey = Boolean(
            s.openaiApiKey.trim() ||
              ((s.provider === "openai" || s.provider === "openrouter" || s.provider === "custom") &&
                (s.apiKey.trim() || s.provider === "custom"))
          );

          const setupScript = `
cat > /tmp/t3-auth-mode.env <<'EOF'
T3_USE_ANTHROPIC_BRIDGE=${hasAnthropicKey ? "1" : "0"}
T3_USE_OPENAI_BRIDGE=${hasOpenAiKey ? "1" : "0"}
EOF
chmod 644 /tmp/t3-auth-mode.env

cat > /usr/local/bin/codex <<'EOF'
#!/bin/sh
export HOME="/home/user"
export CODEX_HOME="/home/user/.codex"
[ -f /tmp/t3-auth-mode.env ] && . /tmp/t3-auth-mode.env
case "\${1:-}" in
  login|logout|exec|app-server|mcp|features|completion|cloud|apply|sandbox|--version|-V|--help|-h)
    if [ "\${1:-}" = "login" ] || [ "\${1:-}" = "logout" ]; then
      unset OPENAI_API_KEY OPENAI_BASE_URL
      exec /opt/agents/bin/codex "$@"
    fi
    if [ "\${T3_USE_OPENAI_BRIDGE:-0}" = "1" ]; then
      export OPENAI_API_KEY="\${OPENAI_API_KEY:-sk-host-proxy-isolated}"
      exec /opt/agents/bin/codex -c 'model_provider="host_vsock"' "$@"
    fi
    exec /opt/agents/bin/codex "$@"
    ;;
  *)
    if [ "\${T3_USE_OPENAI_BRIDGE:-0}" = "1" ]; then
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
[ -f /tmp/t3-auth-mode.env ] && . /tmp/t3-auth-mode.env
if [ "\${1:-}" = "auth" ] || [ "\${1:-}" = "setup-token" ] || [ "\${T3_USE_ANTHROPIC_BRIDGE:-0}" != "1" ]; then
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

cat > /etc/profile.d/t3-agents.sh <<'EOF'
export PATH="/run/kw/bin:/usr/local/bin:/opt/agents/bin:$PATH"
export LANG="C.UTF-8"
export LC_ALL="C.UTF-8"
export TERM="\${TERM:-xterm-256color}"
export CODEX_HOME="/home/user/.codex"
export DISABLE_AUTOUPDATER=1
export DISABLE_TELEMETRY=1
EOF
`;
          await vm.exec("/bin/sh", ["-c", setupScript], { user: "root", timeout: 15000 });
          this.pushLog(
            `[agents] Mounted demand-paged arm64 CLIs (claude, codex) at /opt/agents (${mountAgents.stdout.trim()})`
          );
        }
      }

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
      await vm.exec("/bin/sh", ["-c", "cd /workspace && uname -r"], {
        cwd: "/workspace",
        timeout: 25000,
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
        apiBridgeReady,
      });

      this.pushLog(
        `[sandbox] Linux kernel ready in ${bootMs} ms (distro: ${opts.distro}, memory: ${vm.memoryMiB} MiB, agents: ${agentsMounted}, vsockBridge: ${apiBridgeReady})`
      );
      this.emitFsChange(false);

      this.statsTimer = window.setInterval(() => {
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

  public async resetSandbox(opts?: BootOptions & { wipeLinuxDisk?: boolean }): Promise<void> {
    await this.shutdown();
    if (opts?.wipeLinuxDisk) {
      await resetDataDisk({ name: LINUX_DATA_DISK_NAME }).catch(() => {});
    }
    await clearPersistedWorkspace();
    this.seedStarterFiles();
    await this.flushWorkspaceToIdb();
    this.emitFsChange(false);
    await this.boot(opts ?? this.currentOptions);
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
    const res = await this.vm.exec("/bin/sh", ["-c", command], {
      cwd: opts?.cwd || "/workspace",
      timeout: opts?.timeout ?? 30000,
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
    this.emitFsChange(true);
    return res;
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
    this.emitFsChange(true);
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
    const res = await this.vm.exec("/bin/sh", ["-c", "tar -czf - -C /workspace ."], {
      cwd: "/workspace",
      encoding: "buffer",
      timeout: 30000,
    });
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

  // ---- Workspace MemoryFs & Baseline Diff Helpers ----

  private toMemPath(guestPath: string): string | null {
    const cleaned = guestPath.replace(/\/+/g, "/");
    if (cleaned === "/workspace" || cleaned === "/workspace/") return "/";
    if (cleaned.startsWith("/workspace/")) {
      return cleaned.slice("/workspace".length);
    }
    if (!cleaned.startsWith("/")) {
      return "/" + cleaned;
    }
    return null;
  }

  public isWorkspacePath(guestPath: string): boolean {
    return this.toMemPath(guestPath) !== null;
  }

  public readWorkspaceFile(guestPath: string): string | null {
    const mp = this.toMemPath(guestPath);
    if (!mp) return null;
    if (!this.memFs.exists(mp)) return null;
    const st = this.memFs.stat(mp);
    if (!st || st.type !== "file") return null;
    return this.memFs.readText(mp);
  }

  public writeWorkspaceFile(guestPath: string, content: string): void {
    const mp = this.toMemPath(guestPath);
    if (!mp) throw new Error(`Path is outside /workspace: ${guestPath}`);
    const mode = mp.endsWith(".sh") ? 0o755 : 0o644;
    this.memFs.writeFile(mp, content, { mode });
    this.emitFsChange(true);
  }

  public deleteWorkspacePath(guestPath: string): void {
    const mp = this.toMemPath(guestPath);
    if (!mp || mp === "/") return;
    this.memFs.rm(mp, { recursive: true, force: true });
    this.emitFsChange(true);
  }

  public listWorkspaceTree(): FileNode[] {
    const walk = (memDir: string): FileNode[] => {
      let entries;
      try {
        entries = this.memFs.readdir(memDir);
      } catch {
        return [];
      }
      const nodes: FileNode[] = [];
      for (const entry of entries) {
        if (entry.name === ".git") continue;
        const childMem = memDir === "/" ? `/${entry.name}` : `${memDir}/${entry.name}`;
        const guestPath = `/workspace${childMem}`;
        if (entry.type === "dir") {
          nodes.push({
            name: entry.name,
            path: guestPath,
            kind: "dir",
            children: walk(childMem),
          });
        } else {
          const st = this.memFs.stat(childMem);
          nodes.push({
            name: entry.name,
            path: guestPath,
            kind: "file",
            size: st?.size ?? 0,
          });
        }
      }
      nodes.sort((a, b) => {
        if (a.kind !== b.kind) return a.kind === "dir" ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
      return nodes;
    };
    return walk("/");
  }

  public flattenWorkspaceFiles(): Record<string, string> {
    const out: Record<string, string> = {};
    const walk = (memDir: string) => {
      for (const entry of this.memFs.readdir(memDir)) {
        if (entry.name === ".git") continue;
        const childMem = memDir === "/" ? `/${entry.name}` : `${memDir}/${entry.name}`;
        if (entry.type === "dir") {
          walk(childMem);
        } else if (entry.type === "file") {
          try {
            const bytes = this.memFs.readFile(childMem);
            if (bytes.includes(0)) continue;
            out[childMem.slice(1)] = textDecoder.decode(bytes);
          } catch {
            // skip unreadable files
          }
        }
      }
    };
    walk("/");
    return out;
  }

  public getWorkspaceBaseline(): Record<string, string> {
    return { ...this.baseline };
  }

  public getWorkspaceChanges(): WorkspaceFileChange[] {
    return computeWorkspaceChanges(this.baseline, this.flattenWorkspaceFiles());
  }

  public async restoreFullWorkspaceState(
    files: Record<string, string>,
    baseline: Record<string, string>,
    repoName: string | null
  ): Promise<number> {
    if (this.vm && this.telemetry.status === "ready") {
      await this.exec("find /workspace -mindepth 1 -maxdepth 1 ! -name .git -exec rm -rf {} +");
      for (const [relPath, content] of Object.entries(files)) {
        const clean = relPath.replace(/^\/+/, "");
        if (!clean) continue;
        await this.writeFileCoherent(`/workspace/${clean}`, content);
      }
    } else {
      this.clearMemFsOnly();
      for (const [relPath, content] of Object.entries(files)) {
        const clean = relPath.replace(/^\/+/, "");
        if (!clean) continue;
        this.memFs.writeFile("/" + clean, textEncoder.encode(content), {
          mode: clean.endsWith(".sh") ? 0o755 : 0o644,
        });
      }
    }
    this.baseline = { ...baseline };
    this.repoName = repoName;
    await this.flushWorkspaceToIdb();
    this.emitFsChange(false);
    return Object.keys(files).length;
  }

  public async addDroppedFiles(files: FileList | File[]): Promise<string[]> {
    const added: string[] = [];
    for (const file of Array.from(files)) {
      if (file.size > 4 * 1024 * 1024) continue;
      const cleanName = (file.webkitRelativePath || file.name).replace(/^\/+/, "");
      if (!cleanName) continue;
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (bytes.includes(0)) {
        // Binary file: write directly to MemoryFs
        this.memFs.writeFile("/" + cleanName, bytes, { mode: 0o644 });
      } else {
        const text = textDecoder.decode(bytes);
        await this.writeFileCoherent(`/workspace/${cleanName}`, text);
      }
      added.push(`/workspace/${cleanName}`);
    }
    this.emitFsChange(true);
    return added;
  }

  public resetBaselineToCurrent(): void {
    this.baseline = this.flattenWorkspaceFiles();
    this.emitFsChange(true);
  }

  public async revertWorkspaceFile(relPath: string): Promise<void> {
    const guestPath = `/workspace/${relPath}`;
    if (Object.prototype.hasOwnProperty.call(this.baseline, relPath)) {
      await this.writeFileCoherent(guestPath, this.baseline[relPath]);
    } else {
      await this.deleteFileCoherent(guestPath);
    }
  }

  public createWorkspaceSnapshot(label: string): WorkspaceSnapshot {
    return {
      id: `snap_${Date.now()}`,
      label,
      createdAt: Date.now(),
      files: this.flattenWorkspaceFiles(),
    };
  }

  public async restoreWorkspaceSnapshot(snap: WorkspaceSnapshot): Promise<void> {
    if (this.vm && this.telemetry.status === "ready") {
      await this.exec("find /workspace -mindepth 1 -maxdepth 1 ! -name .git -exec rm -rf {} +");
      for (const [relPath, content] of Object.entries(snap.files)) {
        await this.writeFileCoherent(`/workspace/${relPath}`, content);
      }
    } else {
      this.clearMemFsOnly();
      for (const [relPath, content] of Object.entries(snap.files)) {
        const normalized = "/" + relPath.replace(/^\/+/, "");
        this.memFs.writeFile(normalized, textEncoder.encode(content), {
          mode: normalized.endsWith(".sh") ? 0o755 : 0o644,
        });
      }
    }
    this.emitFsChange(true);
  }

  public async replaceWorkspaceWithFiles(
    files: Record<string, { bytes: Uint8Array; mode: number }>,
    repoName: string | null
  ): Promise<number> {
    if (this.vm && this.telemetry.status === "ready") {
      await this.exec("find /workspace -mindepth 1 -maxdepth 1 -exec rm -rf {} +");
    }
    this.clearMemFsOnly();

    const nextBaseline: Record<string, string> = {};
    let count = 0;
    for (const [relPath, entry] of Object.entries(files)) {
      const cleanRel = relPath.replace(/^\/+/, "");
      if (!cleanRel) continue;
      this.memFs.writeFile("/" + cleanRel, entry.bytes, { mode: entry.mode });
      if (!entry.bytes.includes(0)) {
        nextBaseline[cleanRel] = textDecoder.decode(entry.bytes);
      }
      count++;
    }

    this.baseline = nextBaseline;
    this.repoName = repoName;
    await this.flushWorkspaceToIdb();
    this.emitFsChange(false);
    return count;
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
