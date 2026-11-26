import type { ChatMessage } from "../types";
import type { LlmConversationMessage } from "../agent/llmClient";

export type DriverKind = "native-harness" | "claude-cli" | "codex-cli";

export type ThreadStatus = "idle" | "running" | "error";

export interface ThreadRecord {
  id: string;
  title: string;
  driver: DriverKind;
  model: string;
  /** Working directory inside Linux (/workspace or a git worktree path) */
  cwd: string;
  /** Optional git branch associated with this thread */
  branch?: string;
  /** Pinned threads stay at the top of the sidebar */
  pinned?: boolean;
  /** External CLI session id for multi-turn resume (Claude session_id / Codex thread_id) */
  externalSessionId?: string;
  status: ThreadStatus;
  createdAt: number;
  updatedAt: number;
  messages: ChatMessage[];
  /** Conversation history for the native harness driver */
  nativeHistory: LlmConversationMessage[];
}

export interface DriverDescriptor {
  kind: DriverKind;
  label: string;
  shortLabel: string;
  description: string;
  requiresRealCli: boolean;
  defaultModel: string;
  models: string[];
}

export const BUILT_IN_DRIVERS: DriverDescriptor[] = [
  {
    kind: "claude-cli",
    label: "Claude Code CLI (Real arm64 Binary)",
    shortLabel: "Claude CLI",
    description:
      "Spawns the real official Anthropic `claude` binary inside Wasm Linux over stdio stream-json (OAuth over Wisp or host AF_VSOCK API key).",
    requiresRealCli: true,
    defaultModel: "default",
    models: ["default", "opus", "sonnet", "haiku", "fable"],
  },
  {
    kind: "codex-cli",
    label: "OpenAI Codex CLI (Real arm64 Rust Binary)",
    shortLabel: "Codex CLI",
    description:
      "Spawns the real official OpenAI `codex` Rust binary (`codex exec --json`) inside Wasm Linux, with live models from `codex app-server`.",
    requiresRealCli: true,
    defaultModel: "default",
    models: ["default"],
  },
  {
    kind: "native-harness",
    label: "Native Browser Harness (Fast / Demo / Multi-Provider)",
    shortLabel: "Browser Harness",
    description:
      "Runs the agentic tool loop natively in host JS with zero CLI cold-start, driving Linux via vm.exec(). Supports Demo Mode, Anthropic, OpenAI, OpenRouter, and Ollama.",
    requiresRealCli: false,
    defaultModel: "demo-scripted",
    models: ["demo-scripted"],
  },
];
