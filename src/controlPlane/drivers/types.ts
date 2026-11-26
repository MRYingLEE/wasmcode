import type { ApprovalDecision } from "../../agent/agentLoop";
import type { SandboxKernel } from "../../sandbox/kernelManager";
import type { AgentSettings, ChatMessage, ToolCallItem } from "../../types";
import type { ThreadRecord } from "../contracts";

export interface DriverTurnParams {
  thread: ThreadRecord;
  userInput: string;
  sandbox: SandboxKernel;
  settings: AgentSettings;
  signal: AbortSignal;
  onMessageUpsert: (msg: ChatMessage) => void;
  onExternalSessionId?: (sessionId: string) => void;
  onRequestApproval: (tool: ToolCallItem) => Promise<ApprovalDecision>;
  onAllowSession?: () => void;
}

export interface DriverTurnResult {
  nativeHistory?: ThreadRecord["nativeHistory"];
  externalSessionId?: string;
}

export interface ProviderDriver {
  kind: ThreadRecord["driver"];
  runTurn(params: DriverTurnParams): Promise<DriverTurnResult>;
}
