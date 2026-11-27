import type { SandboxKernel } from "../sandbox/kernelManager";
import type { AgentSettings, ChatMessage, ToolCallItem } from "../types";
import { callLlmStream, type LlmConversationMessage } from "./llmClient";
import { executeTool, summarizeToolInput, toolRequiresApproval } from "./tools";

export const SYSTEM_PROMPT = `You are an autonomous coding agent running inside WASMCode's browser-sandboxed Linux environment (unkernel: Linux 7.x kernel compiled to WebAssembly, booting Alpine Linux aarch64).

Key environment facts:
- Your workspace is mounted at /workspace (a 9p host-backed filesystem persisted to IndexedDB that updates the user's File Explorer and git-diff Changes tab in real time).
- Pre-baked developer toolchain (alpine-dev): python3, pip, node, npm, git, rg (ripgrep), gcc, g++, make, strace, bash, jq, sqlite3, curl, diff, patch, nc, tar, gzip, awk, sed, find, apk.
- Guest-to-browser host commands are available on PATH in /run/kw/bin: wc-render (render HTML/SVG to Live Canvas), wc-open (open file in Editor), wc-preview (open Web Preview over AF_VSOCK), wc-clip, wc-toast, wc-snapshot, wc-theme, wc-help.
- If the user enabled persistent Linux root storage, packages installed via \`sudo apk add\` persist across reloads.
- If you start an HTTP server inside Linux (e.g. \`sh /workspace/web/serve.sh\` or \`python3 -m http.server 8000 -d /workspace/web\`), the user can preview it in the Preview tab over AF_VSOCK.
- You run inside the browser's WebAssembly sandbox; host API keys are kept outside Linux memory in host JS.

Style guidelines:
- Act autonomously using tools (Read, Edit, Write, Bash, Glob, Grep, LS).
- Read files before editing them and verify changes by running tests or commands.
- Keep explanations concise, concrete, and formatted in clean Markdown.`;

export type ApprovalDecision = "allow" | "allow_session" | "deny";

export interface RunAgentTurnParams {
  userInput: string;
  history: LlmConversationMessage[];
  sandbox: SandboxKernel;
  settings: AgentSettings;
  signal: AbortSignal;
  onMessageUpsert: (msg: ChatMessage) => void;
  onRequestApproval: (tool: ToolCallItem) => Promise<ApprovalDecision>;
  onAllowSession?: () => void;
}

export async function runAgentTurn(params: RunAgentTurnParams): Promise<LlmConversationMessage[]> {
  const {
    userInput,
    sandbox,
    settings,
    signal,
    onMessageUpsert,
    onRequestApproval,
    onAllowSession,
  } = params;

  const conversation: LlmConversationMessage[] = [...params.history, { role: "user", content: userInput }];
  let sessionAutoApprove = settings.permissionMode === "auto";
  const maxSteps = 12;

  for (let step = 0; step < maxSteps; step++) {
    if (signal.aborted) break;

    const assistantMsgId = `asst_${Date.now()}_${step}`;
    let currentText = "";
    const toolItems: ToolCallItem[] = [];

    const pushState = (isStreaming: boolean) => {
      onMessageUpsert({
        id: assistantMsgId,
        role: "assistant",
        text: currentText,
        toolCalls: toolItems.length > 0 ? [...toolItems] : undefined,
        timestamp: Date.now(),
        isStreaming,
      });
    };

    pushState(true);

    const turn = await callLlmStream({
      settings,
      systemPrompt: SYSTEM_PROMPT,
      messages: conversation,
      onTextDelta: (delta) => {
        currentText += delta;
        pushState(true);
      },
      signal,
    });

    currentText = turn.text;

    if (turn.toolCalls.length === 0) {
      conversation.push({ role: "assistant", text: currentText, toolCalls: [] });
      pushState(false);
      break;
    }

    conversation.push({
      role: "assistant",
      text: currentText,
      toolCalls: turn.toolCalls,
    });

    for (const tc of turn.toolCalls) {
      toolItems.push({
        id: tc.id,
        name: tc.name,
        input: tc.input,
        status: !sessionAutoApprove && toolRequiresApproval(tc.name) ? "pending_approval" : "running",
        summary: summarizeToolInput(tc.name, tc.input),
      });
    }
    pushState(true);

    const resultsForLlm: Array<{ toolUseId: string; name: string; content: string; isError: boolean }> = [];

    for (let i = 0; i < turn.toolCalls.length; i++) {
      if (signal.aborted) break;
      const tc = turn.toolCalls[i];
      const item = toolItems[i];

      if (!sessionAutoApprove && toolRequiresApproval(tc.name)) {
        item.status = "pending_approval";
        pushState(true);
        const decision = await onRequestApproval(item);
        if (decision === "deny") {
          item.status = "denied";
          item.error = "Denied by user";
          pushState(true);
          resultsForLlm.push({
            toolUseId: tc.id,
            name: tc.name,
            content: "Tool execution denied by user.",
            isError: true,
          });
          continue;
        }
        if (decision === "allow_session") {
          sessionAutoApprove = true;
          onAllowSession?.();
        }
      }

      item.status = "running";
      pushState(true);

      const t0 = performance.now();
      const res = await executeTool(sandbox, tc.name, tc.input, signal);
      item.durationMs = Math.round(performance.now() - t0);
      item.status = res.isError ? "error" : "done";
      item.stdout = res.stdout;
      item.stderr = res.stderr;
      item.exitCode = res.exitCode;
      item.diff = res.diff;
      item.filePath = res.filePath;
      if (res.isError) item.error = res.stderr || res.content;
      pushState(true);

      resultsForLlm.push({
        toolUseId: tc.id,
        name: tc.name,
        content: res.content,
        isError: res.isError,
      });
    }

    pushState(false);
    conversation.push({ role: "tool_results", results: resultsForLlm });
  }

  return conversation;
}
