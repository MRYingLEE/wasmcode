import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { UploadCloud } from "lucide-react";
import type { ApprovalDecision } from "./agent/agentLoop";
import { AgentChat } from "./components/AgentChat";
import { CommandPalette } from "./components/CommandPalette";
import { MobileNav, type MobileView } from "./components/MobileNav";
import { SettingsModal } from "./components/SettingsModal";
import {
  SetupScreen,
  type SetupChoices,
  type SetupRun,
  type SetupStep,
} from "./components/SetupScreen";
import { ThreadSidebar } from "./components/ThreadSidebar";
import { defaultPanelsOpen, isPhoneViewport, useIsMobile, useVisualViewportHeight } from "./hooks/useIsMobile";
import { resolveNativeHarnessCredential } from "./controlPlane/credentials";
import { AGENT_CLI_IDS, AGENT_CLI_PACKAGES, formatMegabytes } from "./sandbox/agentInstall";
import { WorkspacePane, type WorkbenchTab } from "./components/WorkspacePane";
import {
  BUILT_IN_DRIVERS,
  type DriverKind,
  type ThreadRecord,
} from "./controlPlane/contracts";
import {
  discoverAllDriverCatalogs,
  FALLBACK_CLAUDE_MODELS,
  FALLBACK_CODEX_MODELS,
  probeCliAuthStatus,
  type CliAuthStatus,
  type DriverModelCatalog,
} from "./controlPlane/modelDiscovery";
import { getProviderDriver } from "./controlPlane/providerRegistry";
import type { ProxyLogEntry } from "./controlPlane/vsockApiBridge";
import {
  createSandboxCapsule,
  downloadSandboxCapsule,
  parseSandboxCapsule,
} from "./sandbox/capsule";
import { sandboxKernel } from "./sandbox/kernelManager";
import {
  applyChangesToLocalDirectory,
  openLocalDirectory,
  type FsDirectoryHandle,
} from "./sandbox/localFolder";
import {
  clearPersistedConversation,
  clearPersistedSnapshots,
  clearPersistedThreads,
  loadPersistedThreads,
  onStorageWarning,
  savePersistedThreads,
} from "./sandbox/persistence";
import {
  applyThemeToDocument,
  BUILT_IN_THEMES,
  loadThemeState,
  resolveActiveTheme,
  saveThemeState,
  type ThemeSettingsState,
} from "./theme/themes";
import type {
  AgentSettings,
  CanvasArtifact,
  ChatMessage,
  FileChangeKind,
  FileNode,
  FrozenVmInfo,
  HostCommandLog,
  KernelTelemetry,
  PermissionMode,
  PersistenceStatus,
  ToolCallItem,
  WorkspaceFileChange,
  WorkspaceSnapshot,
} from "./types";

const SETTINGS_STORAGE_KEY = "t3code-browser:settings:v4";

/**
 * unkernel's default Wisp relay accepts a fixed list of origins, so a deployed
 * build without its own relay starts air-gapped instead of with networking that
 * cannot connect. The agent CLIs and the key bridge work either way.
 */
function defaultNetworkEnabled(): boolean {
  if ((import.meta.env.VITE_WISP_URL as string | undefined)?.trim()) return true;
  if (typeof window === "undefined") return true;
  const host = window.location.hostname;
  return host === "localhost" || host === "127.0.0.1" || host === "[::1]";
}

const SETUP_STORAGE_KEY = "wasmcode:setup:v1";
const PHONE_AUTOBOOT_STORAGE_KEY = "wasmcode:phone-autoboot:v1";

type BootGate = "setup" | "resume" | null;

/**
 * What stands between a page load and booting the VM. A first visit gets the
 * setup screen. A phone that has been set up is asked before each boot, because
 * a boot can download the Linux image again. `?setup` forces the setup screen.
 */
function initialBootGate(): BootGate {
  try {
    if (new URLSearchParams(window.location.search).has("setup")) return "setup";
    if (!localStorage.getItem(SETUP_STORAGE_KEY)) {
      // A browser that already has settings was in use before setup existed.
      if (!localStorage.getItem(SETTINGS_STORAGE_KEY)) return "setup";
      localStorage.setItem(SETUP_STORAGE_KEY, "done");
    }
    if (isPhoneViewport() && localStorage.getItem(PHONE_AUTOBOOT_STORAGE_KEY) !== "1") return "resume";
  } catch {
    // Storage is blocked: boot directly, as before.
  }
  return null;
}

const DEMO_PROJECT_MARKERS = ["src/log_analyzer.py", "tests/test_analyzer.py"];

const DEFAULT_SETTINGS: AgentSettings = {
  provider: "anthropic",
  apiKey: "",
  anthropicApiKey: "",
  openaiApiKey: "",
  model: "",
  baseUrl: "",
  permissionMode: "auto",
  enableNetwork: defaultNetworkEnabled(),
  wispUrl: "",
  memoryMiB: 1024,
  cpus: "auto",
  distro: "alpine-dev",
  persistLinuxDisk: true,
  enableRealClis: true,
};

function loadSettings(): AgentSettings {
  try {
    const raw = localStorage.getItem(SETTINGS_STORAGE_KEY);
    if (!raw) return DEFAULT_SETTINGS;
    return { ...DEFAULT_SETTINGS, ...JSON.parse(raw) };
  } catch {
    return DEFAULT_SETTINGS;
  }
}

function makeDefaultThread(driver: DriverKind, settings: AgentSettings): ThreadRecord {
  const meta = BUILT_IN_DRIVERS.find((d) => d.kind === driver) ?? BUILT_IN_DRIVERS[2];
  // The in-page agent's model depends on the provider; it is filled in from the live catalog.
  const model =
    driver === "native-harness" ? (settings.provider === "demo" ? "demo-scripted" : "") : meta.defaultModel;
  return {
    id: `thr_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    title: "New thread",
    driver,
    model,
    cwd: "/workspace",
    status: "idle",
    createdAt: Date.now(),
    updatedAt: Date.now(),
    messages: [],
    nativeHistory: [],
  };
}

export function App() {
  const [settings, setSettings] = useState<AgentSettings>(loadSettings);
  const settingsRef = useRef<AgentSettings>(settings);
  settingsRef.current = settings;

  const [showSettings, setShowSettings] = useState(false);
  const [showPalette, setShowPalette] = useState(false);

  // T3 Code Theme & Appearance State
  const [themeState, setThemeState] = useState<ThemeSettingsState>(loadThemeState);
  const [systemPrefTick, setSystemPrefTick] = useState(0);

  const activeTheme = useMemo(() => {
    void systemPrefTick;
    return resolveActiveTheme(themeState);
  }, [themeState, systemPrefTick]);

  const allThemes = useMemo(
    () => [...BUILT_IN_THEMES, ...themeState.customThemes],
    [themeState.customThemes]
  );

  useEffect(() => {
    applyThemeToDocument(themeState);
    if (themeState.appearance !== "system") return;
    const mql = window.matchMedia?.("(prefers-color-scheme: light)");
    if (!mql) return;
    const onChange = () => {
      applyThemeToDocument(themeState);
      setSystemPrefTick((t) => t + 1);
    };
    mql.addEventListener("change", onChange);
    return () => mql.removeEventListener("change", onChange);
  }, [themeState]);

  const handleThemeChange = useCallback((next: ThemeSettingsState) => {
    setThemeState(next);
    saveThemeState(next);
  }, []);

  const themeStateRef = useRef(themeState);
  themeStateRef.current = themeState;

  const handleToggleAppearance = useCallback(() => {
    const isDark = activeTheme.appearance === "dark";
    handleThemeChange({
      ...themeStateRef.current,
      appearance: isDark ? "light" : "dark",
      themeId: isDark ? "paper" : "obsidian",
    });
  }, [activeTheme.appearance, handleThemeChange]);

  // Live Provider Model Discovery & CLI Auth Status
  const [modelCatalogs, setModelCatalogs] = useState<Record<DriverKind, DriverModelCatalog>>({
    "claude-cli": { models: FALLBACK_CLAUDE_MODELS, source: "claude cli aliases" },
    "codex-cli": { models: FALLBACK_CODEX_MODELS, source: "waiting for VM" },
    "native-harness":
      settings.provider === "demo"
        ? {
            models: [{ id: "demo-scripted", label: "Demo Scripted Agent (No Key)", isDefault: true }],
            source: "built-in demo",
          }
        : settings.provider === "anthropic"
        ? { models: FALLBACK_CLAUDE_MODELS.slice(1), source: "add anthropic key for live list" }
        : { models: [], source: "waiting for VM" },
  });

  const [authStatus, setAuthStatus] = useState<CliAuthStatus>({
    claudeLoggedIn: false,
    claudeMethod: "none",
    codexLoggedIn: false,
    codexMethod: "none",
  });

  const terminalSenderRef = useRef<((cmd: string) => void) | null>(null);
  const handleRegisterTerminalSender = useCallback((fn: (cmd: string) => void) => {
    terminalSenderRef.current = fn;
  }, []);

  // T3 Code Resizable & Collapsible Layout State
  // On a phone the chat is the base view: the sidebar slides over it and the
  // workbench covers it, so both start closed.
  const isMobile = useIsMobile();
  const isMobileRef = useRef(isMobile);
  isMobileRef.current = isMobile;
  useVisualViewportHeight(isMobile);
  const [sidebarOpen, setSidebarOpen] = useState(() => defaultPanelsOpen().sidebar);
  const [sidebarWidth, setSidebarWidth] = useState(260);
  const [drawerOpen, setDrawerOpen] = useState(() => defaultPanelsOpen().drawer);
  const lastIsMobile = useRef(isMobile);
  useEffect(() => {
    // Reset the panels only when the layout changes, for example on rotation.
    if (lastIsMobile.current === isMobile) return;
    lastIsMobile.current = isMobile;
    const next = defaultPanelsOpen();
    setSidebarOpen(next.sidebar);
    setDrawerOpen(next.drawer);
  }, [isMobile]);
  const [drawerWidth, setDrawerWidth] = useState(460);
  const [activeTab, setActiveTab] = useState<WorkbenchTab>("terminal");
  const [draggingEdge, setDraggingEdge] = useState<"left" | "right" | null>(null);

  const [toasts, setToasts] = useState<Array<{ id: number; text: string }>>([]);
  const pushToast = useCallback((text: string) => {
    const id = Date.now() + Math.random();
    setToasts((prev) => [...prev.slice(-2), { id, text }]);
    window.setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 2800);
  }, []);

  const [telemetry, setTelemetry] = useState<KernelTelemetry>(() => sandboxKernel.getTelemetry());
  const [persistenceStatus, setPersistenceStatus] = useState<PersistenceStatus>(
    () => sandboxKernel.getPersistenceInfo().status
  );
  const [bootNonce, setBootNonce] = useState(0);
  const [logs, setLogs] = useState<string[]>(() => sandboxKernel.getLogs());
  const [proxyLogs, setProxyLogs] = useState<ProxyLogEntry[]>(() => sandboxKernel.getProxyLogs());
  const [hostCommandLogs, setHostCommandLogs] = useState<HostCommandLog[]>(() =>
    sandboxKernel.getHostCommandLogs()
  );

  // Wasm Superpowers: Live Canvas Artifacts, Guest Preview Override, Frozen RAM & Drag-and-Drop
  const [canvasArtifacts, setCanvasArtifacts] = useState<CanvasArtifact[]>([]);
  const [activeCanvasId, setActiveCanvasId] = useState<string | null>(null);
  const [previewMode, setPreviewMode] = useState<"http" | "canvas">("http");
  const [previewUrlOverride, setPreviewUrlOverride] = useState<string | null>(null);
  const [frozenVm, setFrozenVm] = useState<FrozenVmInfo | null>(() => sandboxKernel.getFrozenVmInfo());
  const [dragActive, setDragActive] = useState(false);

  const [tree, setTree] = useState<FileNode[]>(() => sandboxKernel.listWorkspaceTree());
  const [changes, setChanges] = useState<WorkspaceFileChange[]>(() =>
    sandboxKernel.getWorkspaceChanges()
  );
  const [repoName, setRepoName] = useState<string | null>(() => sandboxKernel.getRepoName());
  const localDirHandleRef = useRef<FsDirectoryHandle | null>(null);
  const [hasLocalHandle, setHasLocalHandle] = useState(false);

  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  const [fileRevision, setFileRevision] = useState(0);

  const [snapshots, setSnapshots] = useState<WorkspaceSnapshot[]>([]);

  const [threads, setThreads] = useState<ThreadRecord[]>(() => [
    makeDefaultThread("native-harness", settingsRef.current),
  ]);
  const [activeThreadId, setActiveThreadId] = useState<string>(() => threads[0].id);
  const threadsRef = useRef<ThreadRecord[]>(threads);
  threadsRef.current = threads;

  const abortControllersRef = useRef<Map<string, AbortController>>(new Map());
  const [pendingApproval, setPendingApproval] = useState<{
    threadId: string;
    toolId: string;
    resolve: (decision: ApprovalDecision) => void;
  } | null>(null);

  const activeThread = useMemo(
    () => threads.find((t) => t.id === activeThreadId) ?? threads[0],
    [threads, activeThreadId]
  );

  const changeMap = useMemo(() => {
    const map: Record<string, FileChangeKind> = {};
    for (const c of changes) map[c.path] = c.kind;
    return map;
  }, [changes]);

  const workspaceFiles = useMemo(() => {
    void fileRevision;
    return Object.keys(sandboxKernel.flattenWorkspaceFiles()).sort();
  }, [fileRevision]);

  const refreshModelsAndAuth = useCallback(
    async (notify = false) => {
      setModelCatalogs((prev) => ({
        "claude-cli": { ...prev["claude-cli"], loading: true },
        "codex-cli": { ...prev["codex-cli"], loading: true },
        "native-harness": { ...prev["native-harness"], loading: true },
      }));
      try {
        const [catalogs, auth] = await Promise.all([
          discoverAllDriverCatalogs(sandboxKernel, settingsRef.current),
          probeCliAuthStatus(sandboxKernel),
        ]);
        setModelCatalogs(catalogs);
        setAuthStatus(auth);
        if (notify) {
          pushToast(
            `Models refreshed · Claude ${catalogs["claude-cli"].models.length} · Codex ${catalogs["codex-cli"].models.length}`
          );
        }
      } catch {
        setModelCatalogs((prev) => ({
          "claude-cli": { ...prev["claude-cli"], loading: false },
          "codex-cli": { ...prev["codex-cli"], loading: false },
          "native-harness": { ...prev["native-harness"], loading: false },
        }));
      }
    },
    [pushToast]
  );

  // Auto-discover live models & CLI auth once VM finishes booting
  useEffect(() => {
    if (bootNonce === 0) return;
    void refreshModelsAndAuth(false);
  }, [bootNonce, refreshModelsAndAuth]);

  const handleRunInTerminal = useCallback((cmd: string) => {
    setActiveTab("terminal");
    setDrawerOpen(true);
    window.setTimeout(() => {
      terminalSenderRef.current?.(cmd);
    }, 180);
  }, []);

  const refreshWorkspaceView = useCallback(() => {
    setTree(sandboxKernel.listWorkspaceTree());
    setChanges(sandboxKernel.getWorkspaceChanges());
    setRepoName(sandboxKernel.getRepoName());
    setFileRevision((r) => r + 1);
  }, []);

  const updateThread = useCallback(
    (threadId: string, updater: (t: ThreadRecord) => ThreadRecord, persist = true) => {
      setThreads((prev) => {
        const next = prev.map((t) => (t.id === threadId ? updater(t) : t));
        if (persist) void savePersistedThreads(next);
        return next;
      });
    },
    []
  );

  // The in-page agent's model list depends on the provider. Move a thread off a
  // model its provider does not offer, for example after the demo is switched on or off.
  useEffect(() => {
    if (activeThread.driver !== "native-harness" || activeThread.status === "running") return;
    const catalog = modelCatalogs["native-harness"];
    if (catalog.loading || catalog.models.length === 0) return;
    if (catalog.models.some((m) => m.id === activeThread.model)) return;
    const fallback = catalog.models.find((m) => m.isDefault) ?? catalog.models[0];
    updateThread(activeThread.id, (t) => ({ ...t, model: fallback.id }));
  }, [activeThread.driver, activeThread.id, activeThread.model, activeThread.status, modelCatalogs, updateThread]);

  // First-run setup and the phone boot prompt
  const [gate, setGate] = useState<BootGate>(initialBootGate);
  const gateRef = useRef(gate);
  gateRef.current = gate;
  const [setupRun, setSetupRun] = useState<SetupRun | null>(null);
  const hydratedRef = useRef<{ promise: Promise<void>; resolve: () => void }>(null as never);
  if (!hydratedRef.current) {
    let resolve = () => {};
    const promise = new Promise<void>((r) => (resolve = r));
    hydratedRef.current = { promise, resolve };
  }
  /** A command to type once the terminal's shell is attached, for example a CLI sign-in. */
  const pendingTerminalCmdRef = useRef<string | null>(null);

  const bootVm = useCallback(async (s: AgentSettings) => {
    await sandboxKernel.boot({
      memoryMiB: s.memoryMiB,
      cpus: s.cpus,
      enableNetwork: s.enableNetwork,
      wispUrl: s.wispUrl,
      distro: s.distro,
      persistLinuxDisk: s.persistLinuxDisk,
      enableRealClis: s.enableRealClis,
    });
    setBootNonce((n) => n + 1);
  }, []);

  // Global T3 Code keyboard shortcuts: ⌘K palette, ⌘B sidebar, ⌘J terminal, ⌘, settings, Escape modal
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setShowPalette((v) => !v);
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "b") {
        e.preventDefault();
        setSidebarOpen((v) => !v);
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "j") {
        e.preventDefault();
        setDrawerOpen((open) => {
          if (open && activeTab === "terminal") return false;
          setActiveTab("terminal");
          return true;
        });
      } else if ((e.metaKey || e.ctrlKey) && e.key === ",") {
        e.preventDefault();
        setShowSettings((v) => !v);
      } else if (e.key === "Escape") {
        if (showPalette) setShowPalette(false);
        else if (showSettings) setShowSettings(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [activeTab, showPalette, showSettings]);

  // Smooth drag resizing for left sidebar & right drawer
  useEffect(() => {
    if (!draggingEdge) return;
    const onMove = (e: PointerEvent) => {
      if (draggingEdge === "left") {
        setSidebarWidth(Math.min(380, Math.max(210, e.clientX)));
      } else {
        setDrawerWidth(Math.min(760, Math.max(320, window.innerWidth - e.clientX)));
      }
    };
    const onUp = () => setDraggingEdge(null);
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
  }, [draggingEdge]);

  const handlePushCanvasArtifact = useCallback((artifact: CanvasArtifact) => {
    setCanvasArtifacts((prev) => [artifact, ...prev].slice(0, 15));
    setActiveCanvasId(artifact.id);
    setPreviewMode("canvas");
    setActiveTab("preview");
    if (!isMobileRef.current) setDrawerOpen(true);
    pushToast(`Rendered "${artifact.title}" in Live Canvas`);
  }, [pushToast]);

  const handleRenderInlineHtml = useCallback(
    (html: string, title: string) => {
      const trimmed = html.trim();
      const doc = trimmed.startsWith("<svg")
        ? `<!doctype html><html><body style="margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#09090b;color:#f4f4f5;padding:16px;box-sizing:border-box;">${trimmed}</body></html>`
        : html;
      handlePushCanvasArtifact({
        id: `art_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        title,
        html: doc,
        createdAt: Date.now(),
        source: "Chat code block",
      });
    },
    [handlePushCanvasArtifact]
  );

  // Bind Guest -> Browser Host Commands (/run/kw/bin/t3-*)
  useEffect(() => {
    sandboxKernel.bindHostCallbacks({
      onOpenFile: (guestPath) => {
        setSelectedFile(guestPath);
        setActiveTab("editor");
        if (isMobileRef.current) pushToast(`Opened ${guestPath.split("/").pop()} in Editor`);
        else setDrawerOpen(true);
      },
      onOpenPreview: (url) => {
        setPreviewUrlOverride(url);
        setPreviewMode("http");
        setActiveTab("preview");
        if (isMobileRef.current) pushToast("Preview is ready");
        else setDrawerOpen(true);
      },
      onRenderArtifact: handlePushCanvasArtifact,
      onToast: (msg) => pushToast(msg),
      onCreateSnapshot: (label) => {
        void sandboxKernel
          .createWorkspaceSnapshot(label)
          .then(() => {
            pushToast(`Saved checkpoint: ${label}`);
          })
          .catch((err) => {
            pushToast(`Snapshot failed: ${err instanceof Error ? err.message : String(err)}`);
          });
      },
      onSelectTheme: (themeId) => {
        const all = [...BUILT_IN_THEMES, ...themeStateRef.current.customThemes];
        const found = all.find((t) => t.id === themeId);
        if (!found) return false;
        handleThemeChange({
          ...themeStateRef.current,
          themeId: found.id,
          appearance: found.appearance,
        });
        pushToast(`Theme switched from Linux: ${found.name}`);
        return true;
      },
    });
  }, [handlePushCanvasArtifact, handleThemeChange, pushToast]);

  // Hydrate IDB & boot Wasm Linux kernel
  useEffect(() => {
    sandboxKernel.bindSettingsGetter(() => settingsRef.current);
    const hydrated = hydratedRef.current;

    const unsubTelemetry = sandboxKernel.onTelemetry(setTelemetry);
    const unsubPersistence = sandboxKernel.onPersistence((s) => setPersistenceStatus(s));
    const unsubSnapshots = sandboxKernel.onSnapshots(setSnapshots);
    const unsubFs = sandboxKernel.onFsChange(refreshWorkspaceView);
    const unsubLog = sandboxKernel.onLog(() => setLogs([...sandboxKernel.getLogs()]));
    const unsubProxy = sandboxKernel.onProxyLogs(setProxyLogs);
    const unsubHostCmds = sandboxKernel.onHostCommandLogs(setHostCommandLogs);
    const unsubStorageWarn = onStorageWarning((ev) => {
      pushToast(ev.message);
    });

    (async () => {
      const [wsInfo, savedThreads] = await Promise.all([
        sandboxKernel.hydrateFromPersistence({ createInitialSnapshotLabel: "Initial workspace" }),
        loadPersistedThreads(),
      ]);

      if (wsInfo.error) {
        pushToast(wsInfo.error.message);
      }
      if (wsInfo.snapshotError) {
        pushToast(wsInfo.snapshotError.message);
      }

      refreshWorkspaceView();

      if (savedThreads && savedThreads.length > 0) {
        setThreads(savedThreads);
        setActiveThreadId(savedThreads[0].id);
      }

      if (wsInfo.restored) {
        const files = sandboxKernel.flattenWorkspaceFiles();
        const firstPath = files["src/log_analyzer.py"] !== undefined ? "src/log_analyzer.py" : Object.keys(files).sort()[0];
        if (firstPath) setSelectedFile(`/workspace/${firstPath}`);
      }

      hydrated.resolve();
      // Setup, or a phone waiting for a tap, boots the VM later.
      if (gateRef.current) return;
      await bootVm(loadSettings()).catch(() => {});
    })();

    return () => {
      unsubTelemetry();
      unsubPersistence();
      unsubSnapshots();
      unsubFs();
      unsubLog();
      unsubProxy();
      unsubHostCmds();
      unsubStorageWarn();
    };
  }, [bootVm, pushToast, refreshWorkspaceView]);

  const appendSystemMessage = useCallback(
    (threadId: string, text: string) => {
      updateThread(threadId, (t) => ({
        ...t,
        updatedAt: Date.now(),
        messages: [
          ...t.messages,
          { id: `sys_${Date.now()}_${Math.random()}`, role: "system", text, timestamp: Date.now() },
        ],
      }));
    },
    [updateThread]
  );

  const handleToggleDrawerTab = (tab: WorkbenchTab) => {
    if (drawerOpen && activeTab === tab) {
      setDrawerOpen(false);
    } else {
      setActiveTab(tab);
      setDrawerOpen(true);
    }
  };

  const applySettings = (next: AgentSettings) => {
    setSettings(next);
    settingsRef.current = next;
    localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(next));
    if (next.provider === "demo") {
      setModelCatalogs((prev) => ({
        ...prev,
        "native-harness": {
          models: [{ id: "demo-scripted", label: "Demo Scripted Agent (No Key)", isDefault: true }],
          source: "built-in demo",
        },
      }));
    }
  };

  /** The driver a new thread starts on: an installed CLI if there is one. */
  const preferredDriver = (): DriverKind => {
    const clis = sandboxKernel.getTelemetry().agentClis;
    return clis.claude ? "claude-cli" : clis.codex ? "codex-cli" : "native-harness";
  };

  const finishSetup = (choices: SetupChoices | null) => {
    // Start on an agent the user picked, not on one that merely happens to be present.
    const installed = sandboxKernel.getTelemetry().agentClis;
    const picked = choices ? AGENT_CLI_IDS.find((id) => choices.agents[id].enabled && installed[id]) : undefined;
    const driver: DriverKind = !choices
      ? preferredDriver()
      : picked === "claude"
      ? "claude-cli"
      : picked === "codex"
      ? "codex-cli"
      : "native-harness";
    const fresh = makeDefaultThread(driver, settingsRef.current);
    setThreads([fresh]);
    setActiveThreadId(fresh.id);
    void savePersistedThreads([fresh]);
    try {
      localStorage.setItem(SETUP_STORAGE_KEY, "done");
    } catch {
      // Storage is blocked: setup shows again on the next visit.
    }
    refreshWorkspaceView();
    if (choices?.demoProject) setSelectedFile("/workspace/src/log_analyzer.py");

    // Start the first subscription sign-in in the terminal.
    const signIn = choices
      ? AGENT_CLI_IDS.find(
          (id) => installed[id] && choices.agents[id].enabled && choices.agents[id].method === "subscription"
        )
      : undefined;
    // The CLI signs in from inside the VM, so without guest networking the command could only fail.
    if (signIn && settingsRef.current.enableNetwork) {
      pendingTerminalCmdRef.current = signIn === "claude" ? "claude auth login\n" : "codex login --device-auth\n";
      setActiveTab("terminal");
      setDrawerOpen(true);
    }
    setSetupRun(null);
    setGate(null);
  };

  const handleRunSetup = async (choices: SetupChoices) => {
    const wanted = AGENT_CLI_IDS.filter((id) => choices.agents[id].enabled);
    const steps: SetupStep[] = [
      { id: "boot", label: "Boot Linux", status: "pending" },
      ...wanted.map(
        (id): SetupStep => ({ id, label: `Install ${AGENT_CLI_PACKAGES[id].label}`, status: "pending" })
      ),
    ];
    const patchStep = (id: SetupStep["id"], patch: Partial<SetupStep>) =>
      setSetupRun((prev) =>
        prev ? { ...prev, steps: prev.steps.map((st) => (st.id === id ? { ...st, ...patch } : st)) } : prev
      );
    const fail = (id: SetupStep["id"], err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      setSetupRun((prev) =>
        prev
          ? {
              steps: prev.steps.map((st) => (st.id === id ? { ...st, status: "error", percent: undefined } : st)),
              error: { stepId: id, message },
            }
          : prev
      );
    };
    setSetupRun({ steps, error: null });

    const next: AgentSettings = { ...settingsRef.current };
    const claudeKey = choices.agents.claude.apiKey.trim();
    const codexKey = choices.agents.codex.apiKey.trim();
    if (choices.agents.claude.enabled && choices.agents.claude.method === "key" && claudeKey) {
      next.anthropicApiKey = claudeKey;
    }
    if (choices.agents.codex.enabled && choices.agents.codex.method === "key" && codexKey) {
      next.openaiApiKey = codexKey;
    }
    // With no CLI, the demo project runs on the scripted agent, which needs no key.
    if (choices.demoProject && wanted.length === 0) {
      next.provider = "demo";
      next.model = "demo-scripted";
    }
    applySettings(next);

    try {
      await hydratedRef.current.promise;
      if (choices.demoProject) await sandboxKernel.loadDemoWorkspace();
      patchStep("boot", { status: "active" });
      if (sandboxKernel.getTelemetry().status !== "ready") await bootVm(next);
      patchStep("boot", { status: "done", detail: undefined });
    } catch (err) {
      fail("boot", sandboxKernel.getTelemetry().error || err);
      return;
    }

    for (const id of wanted) {
      const pkg = AGENT_CLI_PACKAGES[id];
      if (sandboxKernel.getTelemetry().agentClis[id]) {
        patchStep(id, { status: "done", detail: "Already installed", percent: undefined });
        continue;
      }
      patchStep(id, { status: "active", detail: `0 MB / ${formatMegabytes(pkg.tarballBytes)}`, percent: 0 });
      try {
        await sandboxKernel.installAgentCli(id, {
          onProgress: (p) =>
            patchStep(id, {
              detail:
                p.phase === "download"
                  ? `${formatMegabytes(p.loaded)} / ${formatMegabytes(p.total)}`
                  : "Checking SHA-256",
              percent: Math.min(100, Math.round((p.loaded / p.total) * 100)),
            }),
        });
        patchStep(id, { status: "done", detail: `Version ${pkg.version}`, percent: undefined });
      } catch (err) {
        fail(id, err);
        return;
      }
    }

    void refreshModelsAndAuth(false);
    finishSetup(choices);
  };

  const handleSkipSetup = () => {
    finishSetup(null);
    void hydratedRef.current.promise.then(() => bootVm(settingsRef.current)).catch(() => {});
  };

  const handleResumeBoot = (remember: boolean) => {
    if (remember) {
      try {
        localStorage.setItem(PHONE_AUTOBOOT_STORAGE_KEY, "1");
      } catch {
        // Storage is blocked: ask again next time.
      }
    }
    setGate(null);
    void hydratedRef.current.promise.then(() => bootVm(settingsRef.current)).catch(() => {});
  };

  const handleLoadDemoProject = async () => {
    try {
      await sandboxKernel.loadDemoWorkspace();
    } catch (err) {
      pushToast(`Could not load the demo project: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    refreshWorkspaceView();
    setSelectedFile("/workspace/src/log_analyzer.py");
    // With no key for the in-page agent, switch it to the scripted demo agent.
    const current = settingsRef.current;
    if (activeThread.driver === "native-harness" && !resolveNativeHarnessCredential(current)) {
      applySettings({ ...current, provider: "demo", model: "demo-scripted" });
      updateThread(activeThread.id, (t) => ({ ...t, model: "demo-scripted" }));
      void refreshModelsAndAuth(false);
    }
    pushToast("Demo project loaded into /workspace");
  };

  const handleTerminalReady = useCallback(() => {
    const cmd = pendingTerminalCmdRef.current;
    if (!cmd) return;
    pendingTerminalCmdRef.current = null;
    window.setTimeout(() => terminalSenderRef.current?.(cmd), 250);
  }, []);

  const handleSelectMobileView = (view: MobileView) => {
    if (view === "chat") {
      setDrawerOpen(false);
    } else {
      setActiveTab(view);
      setDrawerOpen(true);
    }
  };

  const handlePermissionChange = (mode: PermissionMode) => {
    setSettings((prev) => {
      const next = { ...prev, permissionMode: mode };
      localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(next));
      return next;
    });
    pushToast(mode === "auto" ? "Permission mode: Full access" : "Permission mode: Ask first");
  };

  const handleSaveSettings = async (next: AgentSettings, needsReboot: boolean) => {
    setSettings(next);
    settingsRef.current = next;
    localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(next));
    setShowSettings(false);
    if (needsReboot) {
      pushToast("Rebooting Linux VM with updated settings…");
      try {
        await sandboxKernel.boot({
          memoryMiB: next.memoryMiB,
          cpus: next.cpus,
          enableNetwork: next.enableNetwork,
          wispUrl: next.wispUrl,
          distro: next.distro,
          persistLinuxDisk: next.persistLinuxDisk,
          enableRealClis: next.enableRealClis,
        });
        setBootNonce((n) => n + 1);
        pushToast("Linux VM ready");
      } catch (err) {
        appendSystemMessage(
          activeThread.id,
          `Reboot failed: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    } else {
      await sandboxKernel.syncAuthModeToGuest();
      void refreshModelsAndAuth(false);
      pushToast("Settings saved");
    }
  };

  const handleToggleNetwork = () => {
    const next: AgentSettings = {
      ...settingsRef.current,
      enableNetwork: !settingsRef.current.enableNetwork,
    };
    void handleSaveSettings(next, true);
  };

  const handleCreateThread = (driver: DriverKind) => {
    const catalog = modelCatalogs[driver];
    const defaultModel =
      catalog?.models.find((m) => m.isDefault)?.id ||
      catalog?.models[0]?.id ||
      (BUILT_IN_DRIVERS.find((d) => d.kind === driver)?.defaultModel ?? "default");
    const next = { ...makeDefaultThread(driver, settingsRef.current), model: defaultModel };
    setThreads((prev) => {
      const updated = [next, ...prev];
      void savePersistedThreads(updated);
      return updated;
    });
    setActiveThreadId(next.id);
  };

  const handleTogglePinThread = (id: string) => {
    updateThread(id, (t) => ({ ...t, pinned: !t.pinned }));
  };

  const handleRenameThread = (title: string) => {
    updateThread(activeThread.id, (t) => ({ ...t, title, updatedAt: Date.now() }));
  };

  const handleForkThread = () => {
    const forked: ThreadRecord = {
      ...activeThread,
      id: `thr_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      title: `${activeThread.title} (fork)`,
      pinned: false,
      status: "idle",
      externalSessionId: undefined,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      messages: activeThread.messages.map((m) => ({ ...m, isStreaming: false })),
      nativeHistory: [...activeThread.nativeHistory],
    };
    setThreads((prev) => {
      const updated = [forked, ...prev];
      void savePersistedThreads(updated);
      return updated;
    });
    setActiveThreadId(forked.id);
    pushToast(`Forked "${activeThread.title}"`);
  };

  const handleDeleteThread = (id: string) => {
    abortControllersRef.current.get(id)?.abort();
    abortControllersRef.current.delete(id);
    setThreads((prev) => {
      const remaining = prev.filter((t) => t.id !== id);
      const safe = remaining.length > 0 ? remaining : [makeDefaultThread(preferredDriver(), settingsRef.current)];
      if (activeThreadId === id) {
        setActiveThreadId(safe[0].id);
      }
      void savePersistedThreads(safe);
      return safe;
    });
  };

  const handleChangeDriver = (driver: DriverKind) => {
    const catalog = modelCatalogs[driver];
    const meta = BUILT_IN_DRIVERS.find((d) => d.kind === driver) ?? BUILT_IN_DRIVERS[2];
    const nextModel =
      catalog?.models.find((m) => m.isDefault)?.id ||
      catalog?.models[0]?.id ||
      meta.defaultModel;
    updateThread(activeThread.id, (t) => ({
      ...t,
      driver,
      model: nextModel,
      externalSessionId: undefined,
      updatedAt: Date.now(),
    }));
  };

  const handleChangeModel = (model: string) => {
    updateThread(activeThread.id, (t) => ({ ...t, model, updatedAt: Date.now() }));
  };

  const handleCreateSnapshot = async (customLabel?: string) => {
    const label = customLabel || `Snapshot #${snapshots.length + 1} (${new Date().toLocaleTimeString()})`;
    try {
      const snap = await sandboxKernel.createWorkspaceSnapshot(label);
      pushToast(`Saved ${label}`);
      return snap;
    } catch (err) {
      pushToast(`Snapshot failed: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  };

  const handleRestoreSnapshot = async (snap: WorkspaceSnapshot) => {
    try {
      await sandboxKernel.restoreWorkspaceSnapshot(snap, {
        backupLabel: `Before rewind (${new Date().toLocaleTimeString()})`,
      });
      pushToast(`Rewound to "${snap.label}" (undoable via "Before rewind")`);
    } catch (err) {
      pushToast(`Rewind failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleFreezeVm = async () => {
    try {
      const info = await sandboxKernel.freezeLiveVm("Frozen Linux RAM");
      setFrozenVm(info);
      pushToast(`Froze live Linux RAM (${(info.byteLength / (1024 * 1024)).toFixed(0)} MiB)`);
    } catch (err) {
      pushToast(`Freeze failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleResumeVm = async () => {
    try {
      const ms = await sandboxKernel.resumeFrozenVm();
      setBootNonce((n) => n + 1);
      pushToast(`Resumed frozen Linux kernel in ${ms}ms!`);
    } catch (err) {
      pushToast(`Resume failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleDownloadFrozenVm = () => {
    const bytes = sandboxKernel.exportFrozenVmBytes();
    if (!bytes) return;
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const blob = new Blob([copy], { type: "application/octet-stream" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${repoName || "linux-wasm"}.kwvm`;
    a.click();
    URL.revokeObjectURL(url);
    pushToast(`Exported ${(bytes.byteLength / (1024 * 1024)).toFixed(1)} MiB .kwvm RAM image`);
  };

  const handleExportCapsule = async () => {
    try {
      const files = await sandboxKernel.captureWorkspaceEntries({ includeGit: false });
      const currentSnapshots = sandboxKernel.getSnapshots();
      const resolvedMap = new Map<string, Record<string, import("./types").WorkspaceEntry>>();
      for (const s of currentSnapshots) {
        resolvedMap.set(s.id, await sandboxKernel.resolveSnapshotEntriesAsync(s));
      }
      const capsule = createSandboxCapsule({
        repoName,
        themeId: activeTheme.id,
        files,
        baseline: sandboxKernel.getWorkspaceBaseline(),
        snapshots: currentSnapshots,
        resolveSnapshotEntries: (s) => {
          const resolved = resolvedMap.get(s.id);
          if (!resolved) {
            throw new Error(`Missing resolved entries for snapshot "${s.label}" (${s.id})`);
          }
          return resolved;
        },
        threads: threadsRef.current,
      });
      const filename = downloadSandboxCapsule(capsule);
      pushToast(`Exported portable capsule ${filename}`);
    } catch (err) {
      pushToast(`Capsule export failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleImportCapsuleFile = async (file: File) => {
    try {
      const raw = await file.text();
      const capsule = parseSandboxCapsule(raw);
      const count = await sandboxKernel.restoreFullWorkspaceState(
        capsule.files,
        capsule.baseline,
        capsule.repoName
      );
      if (capsule.snapshots.length > 0) {
        await sandboxKernel.ingestSnapshots(capsule.snapshots);
      }
      if (capsule.threads.length > 0) {
        setThreads(capsule.threads);
        setActiveThreadId(capsule.threads[0].id);
        void savePersistedThreads(capsule.threads);
      }
      if (capsule.themeId) {
        const found = allThemes.find((t) => t.id === capsule.themeId);
        if (found) {
          handleThemeChange({
            ...themeStateRef.current,
            themeId: found.id,
            appearance: found.appearance,
          });
        }
      }
      const firstPath = Object.keys(capsule.files).sort()[0];
      if (firstPath) setSelectedFile(`/workspace/${firstPath}`);
      pushToast(`Loaded capsule (${count} files · ${capsule.threads.length} threads)`);
    } catch (err) {
      pushToast(`Capsule import failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleWindowDrop = async (files: FileList) => {
    if (!files || files.length === 0) return;
    const first = files[0];
    if (
      files.length === 1 &&
      (first.name.endsWith(".wbox.json") ||
        first.name.endsWith(".kbox.json") ||
        first.name.endsWith(".t3box.json"))
    ) {
      await handleImportCapsuleFile(first);
      return;
    }
    const added = await sandboxKernel.addDroppedFiles(files);
    if (added.length > 0) {
      setSelectedFile(added[0]);
      setActiveTab("editor");
      setDrawerOpen(true);
      pushToast(`Mounted ${added.length} dropped file${added.length === 1 ? "" : "s"} into /workspace`);
    }
  };

  const handleResetSandbox = async (wipeLinuxDisk = false) => {
    for (const c of abortControllersRef.current.values()) c.abort();
    abortControllersRef.current.clear();

    const freshThread = makeDefaultThread(wipeLinuxDisk ? "native-harness" : preferredDriver(), settingsRef.current);
    setThreads([freshThread]);
    setActiveThreadId(freshThread.id);

    localDirHandleRef.current = null;
    setHasLocalHandle(false);
    await Promise.all([
      clearPersistedConversation(),
      clearPersistedSnapshots(),
      clearPersistedThreads(),
    ]);

    pushToast(wipeLinuxDisk ? "Factory wiping sandbox…" : "Resetting workspace & rebooting VM…");
    await sandboxKernel.resetSandbox({
      memoryMiB: settings.memoryMiB,
      cpus: settings.cpus,
      enableNetwork: settings.enableNetwork,
      wispUrl: settings.wispUrl,
      distro: settings.distro,
      persistLinuxDisk: settings.persistLinuxDisk,
      enableRealClis: settings.enableRealClis,
      wipeLinuxDisk,
      initialSnapshotLabel: "Fresh workspace",
    });
    setBootNonce((n) => n + 1);
    setSelectedFile(null);
    setShowSettings(false);
    pushToast("Fresh sandbox ready");
  };

  const handleOpenFile = (path: string) => {
    setSelectedFile(path);
    setActiveTab("editor");
    setDrawerOpen(true);
  };

  const handleCreateFile = (path: string) => {
    void sandboxKernel.writeFileCoherent(path, "");
    setSelectedFile(path);
    setActiveTab("editor");
    setDrawerOpen(true);
  };

  const handleOpenLocalDirectory = async () => {
    try {
      const result = await openLocalDirectory();
      localDirHandleRef.current = result.handle;
      setHasLocalHandle(true);
      const count = await sandboxKernel.replaceWorkspaceWithFiles(result.files, result.name);
      await sandboxKernel.createWorkspaceSnapshot(`Opened ${result.name}`);

      const firstPath = Object.keys(result.files).sort()[0];
      if (firstPath) setSelectedFile(`/workspace/${firstPath}`);
      pushToast(`Opened "${result.name}" (${count} files isolated in /workspace)`);
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return;
      pushToast(`Open failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleImportFiles = async (files: FileList) => {
    localDirHandleRef.current = null;
    setHasLocalHandle(false);
    const { count, repoName: importedName } = await sandboxKernel.importLocalFiles(files);
    await sandboxKernel.createWorkspaceSnapshot(
      importedName ? `Imported ${importedName}` : "Imported files"
    );
    pushToast(`Imported ${count} files into /workspace`);
  };

  const handleSaveFile = (path: string, content: string) => {
    void sandboxKernel.writeFileCoherent(path, content);
    pushToast(`Saved ${path.split("/").pop()}`);
  };

  const handleRevertFile = (relPath: string) => {
    void sandboxKernel.revertWorkspaceFile(relPath);
    pushToast(`Reverted ${relPath}`);
  };

  const handleApplyToLocalFolder = async () => {
    const handle = localDirHandleRef.current;
    if (!handle) {
      throw new Error("No linked local folder handle. Re-open the folder from the sidebar.");
    }
    const currentChanges = sandboxKernel.getWorkspaceChanges();
    if (currentChanges.length === 0) return;
    const { applied, deleted } = await applyChangesToLocalDirectory(handle, currentChanges);
    sandboxKernel.resetBaselineToCurrent();
    pushToast(`Applied ${applied} written, ${deleted} deleted to "${handle.name}"`);
  };

  const handleDownloadTarGz = async () => {
    const bytes = await sandboxKernel.exportWorkspaceTarGz();
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const blob = new Blob([copy], { type: "application/gzip" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${repoName || "workspace"}.tar.gz`;
    a.click();
    URL.revokeObjectURL(url);
    pushToast(`Downloaded ${repoName || "workspace"}.tar.gz`);
  };

  const handleApprovalDecision = (toolId: string, decision: ApprovalDecision) => {
    if (pendingApproval && pendingApproval.toolId === toolId) {
      pendingApproval.resolve(decision);
      setPendingApproval(null);
    }
  };

  const handleSend = async (prompt: string) => {
    const threadId = activeThread.id;
    const trimmed = prompt.trim();

    if (trimmed === "/clear") {
      updateThread(threadId, (t) => ({
        ...t,
        messages: [],
        nativeHistory: [],
        externalSessionId: undefined,
        status: "idle",
      }));
      return;
    }
    if (trimmed === "/diff") {
      setActiveTab("changes");
      setDrawerOpen(true);
      return;
    }
    if (trimmed === "/snapshot") {
      await handleCreateSnapshot();
      return;
    }
    if (trimmed === "/freeze") {
      await handleFreezeVm();
      return;
    }
    if (trimmed === "/capsule") {
      await handleExportCapsule();
      return;
    }
    if (trimmed === "/rewind") {
      const latest = snapshots[snapshots.length - 1];
      if (latest) await handleRestoreSnapshot(latest);
      else pushToast("No snapshot saved yet");
      return;
    }
    if (trimmed === "/reset") {
      await handleResetSandbox(false);
      return;
    }
    if (trimmed === "/sysinfo") {
      try {
        const res = await sandboxKernel.exec(
          "uname -a && echo \"CPUs: $(nproc)\" && cat /etc/alpine-release && (python3 --version 2>/dev/null || true) && (gcc --version 2>/dev/null | head -n 1 || true) && (node -v 2>/dev/null || true) && (/opt/agents/bin/claude --version 2>/dev/null || true) && (/opt/agents/bin/codex --version 2>/dev/null || true)"
        );
        appendSystemMessage(threadId, res.stdout.trim());
      } catch (err) {
        appendSystemMessage(
          threadId,
          `sysinfo failed: ${err instanceof Error ? err.message : String(err)}`
        );
      }
      return;
    }

    // Wasm Superpower: Zero-overhead automatic pre-turn workspace checkpoint for 1-click Rewind
    const autoSnap = await sandboxKernel.createWorkspaceSnapshot(
      `Before: ${trimmed.slice(0, 32)}${trimmed.length > 32 ? "…" : ""}`
    );

    const userMsg: ChatMessage = {
      id: `user_${Date.now()}`,
      role: "user",
      text: trimmed,
      timestamp: Date.now(),
      snapshotId: autoSnap.id,
    };

    const threadSnapshot = threadsRef.current.find((t) => t.id === threadId) ?? activeThread;
    const isFirstPrompt = threadSnapshot.messages.filter((m) => m.role === "user").length === 0;
    const nextTitle = isFirstPrompt
      ? trimmed.slice(0, 38) + (trimmed.length > 38 ? "…" : "")
      : threadSnapshot.title;

    updateThread(threadId, (t) => ({
      ...t,
      title: nextTitle,
      status: "running",
      updatedAt: Date.now(),
      messages: [...t.messages, userMsg],
    }));

    const controller = new AbortController();
    abortControllersRef.current.set(threadId, controller);
    const turnStartedAt = performance.now();

    try {
      const driver = getProviderDriver(threadSnapshot.driver);
      const result = await driver.runTurn({
        thread: threadSnapshot,
        userInput: trimmed,
        sandbox: sandboxKernel,
        settings: settingsRef.current,
        signal: controller.signal,
        onMessageUpsert: (msg) => {
          const enriched: ChatMessage = msg.isStreaming
            ? msg
            : { ...msg, durationMs: Math.round(performance.now() - turnStartedAt) };
          updateThread(
            threadId,
            (t) => {
              const idx = t.messages.findIndex((m) => m.id === enriched.id);
              const nextMsgs =
                idx === -1
                  ? [...t.messages, enriched]
                  : t.messages.map((m, i) => (i === idx ? enriched : m));
              return { ...t, updatedAt: Date.now(), messages: nextMsgs };
            },
            !enriched.isStreaming
          );
        },
        onExternalSessionId: (sid) => {
          updateThread(threadId, (t) => ({ ...t, externalSessionId: sid }));
        },
        onRequestApproval: (tool: ToolCallItem) =>
          new Promise<ApprovalDecision>((resolve) => {
            setPendingApproval({ threadId, toolId: tool.id, resolve });
          }),
        onAllowSession: () => handlePermissionChange("auto"),
      });

      updateThread(threadId, (t) => ({
        ...t,
        status: "idle",
        updatedAt: Date.now(),
        nativeHistory: result.nativeHistory ?? t.nativeHistory,
        externalSessionId: result.externalSessionId ?? t.externalSessionId,
      }));
    } catch (err) {
      if (!controller.signal.aborted) {
        const errText = err instanceof Error ? err.message : String(err);
        updateThread(threadId, (t) => ({
          ...t,
          status: "error",
          updatedAt: Date.now(),
          messages: [
            ...t.messages,
            { id: `err_${Date.now()}`, role: "system", text: `Error: ${errText}`, timestamp: Date.now() },
          ],
        }));
      } else {
        updateThread(threadId, (t) => ({ ...t, status: "idle" }));
      }
    } finally {
      abortControllersRef.current.delete(threadId);
      setPendingApproval((prev) => (prev?.threadId === threadId ? null : prev));
    }
  };

  const handleStop = () => {
    const id = activeThread.id;
    abortControllersRef.current.get(id)?.abort();
    abortControllersRef.current.delete(id);
    if (pendingApproval?.threadId === id) {
      pendingApproval.resolve("deny");
      setPendingApproval(null);
    }
    updateThread(id, (t) => ({ ...t, status: "idle" }));
  };

  if (gate) {
    return (
      <SetupScreen
        mode={gate}
        subscriptionAvailable={settings.enableNetwork}
        run={
          setupRun && {
            ...setupRun,
            steps: setupRun.steps.map((st) =>
              st.id === "boot" && st.status === "active" ? { ...st, detail: telemetry.stage } : st
            ),
          }
        }
        onRun={(choices) => void handleRunSetup(choices)}
        onContinue={() => finishSetup(null)}
        onSkip={handleSkipSetup}
        onResume={handleResumeBoot}
      />
    );
  }

  return (
    <div
      className={`t3-shell${isMobile ? " is-mobile" : ""}${isMobile && drawerOpen ? " drawer-open" : ""}`}
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes("Files")) {
          e.preventDefault();
          if (!dragActive) setDragActive(true);
        }
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setDragActive(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        setDragActive(false);
        if (e.dataTransfer.files?.length) {
          void handleWindowDrop(e.dataTransfer.files);
        }
      }}
    >
      {dragActive && (
        <div className="drop-overlay">
          <div className="drop-overlay-card">
            <UploadCloud size={28} color="var(--accent)" />
            <div style={{ fontWeight: 600, fontSize: 15 }}>Drop into Wasm Linux /workspace</div>
            <div style={{ fontSize: 12.5, color: "var(--text-muted)" }}>
              Drop any code/data files to mount them immediately, or drop a <code>.wbox.json</code> capsule.
            </div>
          </div>
        </div>
      )}

      {telemetry.status === "error" && (
        <div
          role="alert"
          style={{
            position: "fixed",
            top: 12,
            left: "50%",
            transform: "translateX(-50%)",
            zIndex: 90,
            width: "min(640px, calc(100vw - 32px))",
            padding: "12px 14px",
            borderRadius: 10,
            background: "var(--bg-elevated)",
            border: "1px solid var(--red)",
            boxShadow: "var(--shadow-lg)",
            display: "flex",
            gap: 12,
            alignItems: "flex-start",
            fontSize: 12.5,
            lineHeight: 1.5,
          }}
        >
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontWeight: 600, color: "var(--red)" }}>The Linux VM did not start</div>
            <div style={{ color: "var(--text-muted)", overflowWrap: "anywhere" }}>
              {telemetry.error || telemetry.stage}
            </div>
            <div style={{ color: "var(--text-dim)", marginTop: 4 }}>
              WASMCode needs WebAssembly JSPI: Chrome or Edge 137+, Firefox 153+, or Safari 27+, on a desktop.
            </div>
          </div>
          <button className="btn btn-xs" onClick={() => void handleResetSandbox(false)}>
            Retry
          </button>
        </div>
      )}

      {sidebarOpen && (
        <>
          {isMobile && <div className="mobile-scrim" onClick={() => setSidebarOpen(false)} />}
          <ThreadSidebar
            width={sidebarWidth}
            threads={threads}
            activeThreadId={activeThread.id}
            tree={tree}
            selectedPath={selectedFile}
            telemetry={telemetry}
            persistenceStatus={persistenceStatus}
            repoName={repoName}
            hasLocalHandle={hasLocalHandle}
            changeMap={changeMap}
            activeAppearance={activeTheme.appearance}
            onSelectThread={(id) => {
              setActiveThreadId(id);
              if (isMobile) {
                setSidebarOpen(false);
                setDrawerOpen(false);
              }
            }}
            onCreateThread={(kind) => {
              handleCreateThread(kind);
              if (isMobile) {
                setSidebarOpen(false);
                setDrawerOpen(false);
              }
            }}
            onTogglePinThread={handleTogglePinThread}
            onDeleteThread={handleDeleteThread}
            onOpenCommandPalette={() => {
              setShowPalette(true);
              if (isMobile) setSidebarOpen(false);
            }}
            onToggleAppearance={handleToggleAppearance}
            onSelectFile={(path) => {
              handleOpenFile(path);
              if (isMobile) setSidebarOpen(false);
            }}
            onCreateFile={handleCreateFile}
            onOpenLocalDirectory={() => void handleOpenLocalDirectory()}
            onImportFiles={(files) => void handleImportFiles(files)}
            onToggleNetwork={handleToggleNetwork}
            onOpenSettings={() => {
              setShowSettings(true);
              if (isMobile) setSidebarOpen(false);
            }}
            onCollapseSidebar={() => setSidebarOpen(false)}
          />
          <div
            className={`t3-resizer ${draggingEdge === "left" ? "dragging" : ""}`}
            onPointerDown={() => setDraggingEdge("left")}
          />
        </>
      )}

      <AgentChat
        thread={activeThread}
        isRunning={activeThread.status === "running"}
        telemetry={telemetry}
        settings={settings}
        modelCatalog={modelCatalogs[activeThread.driver]}
        authStatus={authStatus}
        workspaceFiles={workspaceFiles}
        demoProject={DEMO_PROJECT_MARKERS.every((f) => workspaceFiles.includes(f))}
        onLoadDemoProject={() => void handleLoadDemoProject()}
        frozenVm={frozenVm}
        pendingApprovalId={
          pendingApproval?.threadId === activeThread.id ? pendingApproval.toolId : null
        }
        sidebarOpen={sidebarOpen}
        drawerOpen={drawerOpen}
        activeDrawerTab={activeTab}
        changes={changes}
        snapshots={snapshots}
        repoName={repoName}
        onOpenSidebar={() => setSidebarOpen(true)}
        onToggleDrawerTab={handleToggleDrawerTab}
        onChangeDriver={handleChangeDriver}
        onChangeModel={handleChangeModel}
        onRefreshModels={() => void refreshModelsAndAuth(true)}
        onRenameThread={handleRenameThread}
        onForkThread={handleForkThread}
        onRunInTerminal={handleRunInTerminal}
        onRenderHtml={handleRenderInlineHtml}
        onResumeFrozenVm={() => void handleResumeVm()}
        onPermissionChange={handlePermissionChange}
        onCreateSnapshot={() => {
          handleCreateSnapshot();
        }}
        onRestoreSnapshot={(s) => void handleRestoreSnapshot(s)}
        onResetSandbox={() => void handleResetSandbox(false)}
        onSend={(p) => void handleSend(p)}
        onStop={handleStop}
        onApprovalDecision={handleApprovalDecision}
        onOpenFile={handleOpenFile}
        onOpenSettings={() => setShowSettings(true)}
      />

      {/* On a phone the workbench stays mounted, hidden, so the terminal keeps its size and session. */}
      {(drawerOpen || isMobile) && (
        <>
          <div
            className={`t3-resizer ${draggingEdge === "right" ? "dragging" : ""}`}
            onPointerDown={() => setDraggingEdge("right")}
          />
          <WorkspacePane
            width={drawerWidth}
            sandbox={sandboxKernel}
            telemetry={telemetry}
            bootNonce={bootNonce}
            activeTab={activeTab}
            selectedFile={selectedFile}
            fileRevision={fileRevision}
            changes={changes}
            snapshots={snapshots}
            canvasArtifacts={canvasArtifacts}
            activeCanvasId={activeCanvasId}
            previewMode={previewMode}
            previewUrlOverride={previewUrlOverride}
            hostCommandLogs={hostCommandLogs}
            frozenVm={frozenVm}
            repoName={repoName}
            hasLocalHandle={hasLocalHandle}
            logs={logs}
            proxyLogs={proxyLogs}
            terminalPalette={activeTheme.terminal}
            onRegisterTerminalSender={handleRegisterTerminalSender}
            onTerminalReady={handleTerminalReady}
            onTabChange={setActiveTab}
            onPreviewModeChange={setPreviewMode}
            onSelectCanvasId={setActiveCanvasId}
            onRestoreSnapshot={(s) => void handleRestoreSnapshot(s)}
            onFreezeVm={handleFreezeVm}
            onResumeVm={handleResumeVm}
            onDownloadFrozenVm={handleDownloadFrozenVm}
            onExportCapsule={handleExportCapsule}
            onImportCapsuleFile={(f) => void handleImportCapsuleFile(f)}
            onCloseDrawer={() => setDrawerOpen(false)}
            onOpenFile={handleOpenFile}
            onSaveFile={handleSaveFile}
            onRevertFile={handleRevertFile}
            onApplyToLocalFolder={handleApplyToLocalFolder}
            onDownloadTarGz={handleDownloadTarGz}
          />
        </>
      )}

      {isMobile && (
        <MobileNav
          active={drawerOpen ? activeTab : "chat"}
          changeCount={changes.length}
          canvasCount={canvasArtifacts.length}
          onSelect={handleSelectMobileView}
        />
      )}

      {showSettings && (
        <SettingsModal
          settings={settings}
          themeState={themeState}
          authStatus={authStatus}
          modelCatalogs={modelCatalogs}
          telemetry={telemetry}
          onInstallAgentCli={async (id, opts) => {
            await sandboxKernel.installAgentCli(id, opts);
            void refreshModelsAndAuth(true);
          }}
          onRemoveAgentCli={async (id) => {
            await sandboxKernel.removeAgentCli(id);
            void refreshModelsAndAuth(true);
          }}
          onThemeChange={handleThemeChange}
          onRefreshModels={() => void refreshModelsAndAuth(true)}
          onRunInTerminal={handleRunInTerminal}
          onSave={(next, reboot) => void handleSaveSettings(next, reboot)}
          onFactoryWipe={() => void handleResetSandbox(true)}
          onClose={() => setShowSettings(false)}
        />
      )}

      {showPalette && (
        <CommandPalette
          threads={threads}
          themes={allThemes}
          activeThemeId={activeTheme.id}
          isFrozen={Boolean(frozenVm && telemetry.status !== "ready")}
          onClose={() => setShowPalette(false)}
          onSelectThread={setActiveThreadId}
          onCreateThread={handleCreateThread}
          onSelectTheme={(themeId) => {
            const chosen = allThemes.find((t) => t.id === themeId);
            if (!chosen) return;
            handleThemeChange({
              ...themeState,
              themeId: chosen.id,
              appearance: chosen.appearance,
            });
            pushToast(`Theme: ${chosen.name}`);
          }}
          onOpenDrawerTab={(tab) => {
            setActiveTab(tab);
            setDrawerOpen(true);
          }}
          onOpenCanvas={() => {
            setPreviewMode("canvas");
            setActiveTab("preview");
            setDrawerOpen(true);
          }}
          onFreezeOrResumeVm={() => {
            if (frozenVm && telemetry.status !== "ready") void handleResumeVm();
            else void handleFreezeVm();
          }}
          onExportCapsule={handleExportCapsule}
          onRunInTerminal={handleRunInTerminal}
          onRefreshModels={() => void refreshModelsAndAuth(true)}
          onOpenLocalFolder={() => void handleOpenLocalDirectory()}
          onCreateSnapshot={() => {
            handleCreateSnapshot();
          }}
          onRewindSnapshot={() => {
            const latest = snapshots[snapshots.length - 1];
            if (latest) void handleRestoreSnapshot(latest);
            else pushToast("No snapshot saved yet");
          }}
          onToggleNetwork={handleToggleNetwork}
          onOpenSettings={() => setShowSettings(true)}
        />
      )}

      {toasts.length > 0 && (
        <div className="toast-stack">
          {toasts.map((t) => (
            <div key={t.id} className="toast-item">
              {t.text}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export default App;
