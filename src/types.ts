export type ProviderKind = "demo" | "anthropic" | "openai" | "openrouter" | "custom";

export type PermissionMode = "auto" | "ask";

export type DistroProfile = "alpine-dev" | "alpine-minimal";

export type CpuPreference = "auto" | 1 | 2 | 4;

export interface AgentSettings {
  provider: ProviderKind;
  apiKey: string;
  anthropicApiKey: string;
  openaiApiKey: string;
  model: string;
  baseUrl: string;
  permissionMode: PermissionMode;
  enableNetwork: boolean;
  memoryMiB: number;
  cpus: CpuPreference;
  distro: DistroProfile;
  persistLinuxDisk: boolean;
  enableRealClis: boolean;
}

export interface DiffLine {
  kind: "add" | "del" | "ctx";
  text: string;
}

export type ToolStatus = "pending_approval" | "running" | "done" | "error" | "denied";

export interface ToolCallItem {
  id: string;
  name: string;
  input: Record<string, unknown>;
  status: ToolStatus;
  summary: string;
  stdout?: string;
  stderr?: string;
  exitCode?: number | null;
  diff?: DiffLine[];
  filePath?: string;
  durationMs?: number;
  error?: string;
}

export interface ChatMessage {
  id: string;
  role: "user" | "assistant" | "system";
  text: string;
  toolCalls?: ToolCallItem[];
  timestamp: number;
  isStreaming?: boolean;
  driverLabel?: string;
  /** Auto-saved workspace snapshot taken right before this user turn */
  snapshotId?: string;
  /** Turn wall-clock duration in milliseconds */
  durationMs?: number;
}

export interface CanvasArtifact {
  id: string;
  title: string;
  html: string;
  createdAt: number;
  source: string;
}

export interface HostCommandLog {
  id: string;
  command: string;
  args: string[];
  timestamp: number;
}

export interface FrozenVmInfo {
  frozenAt: number;
  memoryMiB: number;
  byteLength: number;
  cpus: number;
  label: string;
}

export interface FileNode {
  name: string;
  path: string;
  kind: "file" | "dir";
  size?: number;
  children?: FileNode[];
}

export type FileChangeKind = "added" | "modified" | "deleted";

export interface WorkspaceFileChange {
  /** Relative path inside /workspace, e.g. "src/log_analyzer.py" */
  path: string;
  /** Absolute guest path, e.g. "/workspace/src/log_analyzer.py" */
  guestPath: string;
  kind: FileChangeKind;
  additions: number;
  deletions: number;
  /** git-apply compatible unified diff for this file */
  patch: string;
  beforeText: string;
  afterText: string;
}

export type KernelStatus = "idle" | "booting" | "ready" | "error";

export type PersistenceStatus = "idle" | "saving" | "saved" | "error";

export interface KernelTelemetry {
  status: KernelStatus;
  stage: string;
  bootMs: number | null;
  memoryMiB: number;
  cpus: number;
  uptimeMs: number;
  jitCompiled: number;
  transport: string;
  networkEnabled: boolean;
  distro: DistroProfile;
  persistentDisk: boolean;
  agentsMounted: boolean;
  apiBridgeReady: boolean;
  error?: string;
}

export interface WorkspaceSnapshot {
  id: string;
  label: string;
  createdAt: number;
  files: Record<string, string>;
}
