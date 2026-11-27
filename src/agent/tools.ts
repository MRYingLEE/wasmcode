import type { SandboxKernel } from "../sandbox/kernelManager";
import { ExecTimeoutError } from "../sandbox/vmExec";
import type { DiffLine } from "../types";
import { computeLineDiff } from "./diff";

export interface ToolSchema {
  name: string;
  description: string;
  input_schema: {
    type: "object";
    properties: Record<string, unknown>;
    required?: string[];
  };
}

export const AGENT_TOOLS: ToolSchema[] = [
  {
    name: "Bash",
    description:
      "Execute a shell command inside the sandboxed Alpine Linux (aarch64) Wasm kernel. Working directory defaults to /workspace. Returns stdout, stderr, and exitCode.",
    input_schema: {
      type: "object",
      properties: {
        command: { type: "string", description: "The shell command to run via /bin/sh -c" },
        description: { type: "string", description: "Short human-readable explanation of what the command does" },
        cwd: { type: "string", description: "Optional working directory (default /workspace)" },
        timeout_ms: { type: "number", description: "Optional timeout in ms (default 30000)" },
      },
      required: ["command"],
    },
  },
  {
    name: "Read",
    description:
      "Read a file from the Linux sandbox with 1-based line numbers. Supports paths in /workspace or anywhere in Linux (e.g. /proc/version, /etc/alpine-release).",
    input_schema: {
      type: "object",
      properties: {
        path: { type: "string", description: "File path (relative to /workspace or absolute)" },
        offset: { type: "number", description: "1-based start line (default 1)" },
        limit: { type: "number", description: "Maximum number of lines to return (default 250)" },
      },
      required: ["path"],
    },
  },
  {
    name: "Write",
    description:
      "Create or overwrite a file in the Linux sandbox. Parent directories are created automatically.",
    input_schema: {
      type: "object",
      properties: {
        path: { type: "string", description: "File path (relative to /workspace or absolute)" },
        content: { type: "string", description: "Complete file contents to write" },
      },
      required: ["path", "content"],
    },
  },
  {
    name: "Edit",
    description:
      "Perform an exact string replacement inside an existing file. Fails if old_string is not found or matches multiple times unless replace_all is true.",
    input_schema: {
      type: "object",
      properties: {
        path: { type: "string", description: "File path to edit" },
        old_string: { type: "string", description: "Exact substring to replace" },
        new_string: { type: "string", description: "Replacement substring" },
        replace_all: { type: "boolean", description: "Replace all occurrences (default false)" },
      },
      required: ["path", "old_string", "new_string"],
    },
  },
  {
    name: "Glob",
    description: "Find files in the sandbox matching a filename pattern (e.g. '*.awk', '*.html').",
    input_schema: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "Shell glob pattern for filename (e.g. *.sh)" },
        path: { type: "string", description: "Directory to search in (default /workspace)" },
      },
      required: ["pattern"],
    },
  },
  {
    name: "Grep",
    description: "Search for a regex pattern across files using grep -rnE.",
    input_schema: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "Extended regular expression pattern" },
        path: { type: "string", description: "Directory or file to search (default /workspace)" },
      },
      required: ["pattern"],
    },
  },
  {
    name: "LS",
    description: "List directory contents in the Linux sandbox.",
    input_schema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Directory path (default /workspace)" },
      },
    },
  },
];

export interface ToolExecutionResult {
  content: string;
  isError: boolean;
  stdout?: string;
  stderr?: string;
  exitCode?: number | null;
  diff?: DiffLine[];
  filePath?: string;
}

function resolvePath(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "/workspace";
  if (trimmed.startsWith("/")) return trimmed.replace(/\/+/g, "/");
  return `/workspace/${trimmed.replace(/^\.\//, "")}`.replace(/\/+/g, "/");
}

function shellQuote(arg: string): string {
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

export function summarizeToolInput(name: string, input: Record<string, unknown>): string {
  switch (name) {
    case "Bash":
      return String(input.description || input.command || "");
    case "Read":
    case "Write":
    case "Edit":
    case "LS":
      return String(input.path || "/workspace");
    case "Glob":
      return `${String(input.pattern || "*")} in ${String(input.path || "/workspace")}`;
    case "Grep":
      return `/${String(input.pattern || "")}/ in ${String(input.path || "/workspace")}`;
    default:
      return JSON.stringify(input).slice(0, 80);
  }
}

export function toolRequiresApproval(name: string): boolean {
  return name === "Bash" || name === "Write" || name === "Edit";
}

export async function executeTool(
  sandbox: SandboxKernel,
  name: string,
  input: Record<string, unknown>,
  signal?: AbortSignal
): Promise<ToolExecutionResult> {
  try {
    switch (name) {
      case "Bash": {
        const command = String(input.command ?? "");
        const cwd = input.cwd ? resolvePath(String(input.cwd)) : "/workspace";
        const timeout = typeof input.timeout_ms === "number" ? input.timeout_ms : 30000;
        try {
          const res = await sandbox.exec(command, { cwd, timeout, signal });
          const stdout = res.stdout.slice(0, 20000);
          const stderr = res.stderr.slice(0, 12000);
          const parts: string[] = [];
          if (stdout) parts.push(stdout);
          if (stderr) parts.push(`[stderr]\n${stderr}`);
          parts.push(`[exit code: ${res.exitCode ?? "signal"}]`);
          return {
            content: parts.join("\n"),
            isError: res.exitCode !== 0,
            stdout,
            stderr,
            exitCode: res.exitCode,
          };
        } catch (err) {
          if (err instanceof ExecTimeoutError) {
            const stdout = err.stdout.slice(0, 20000);
            const stderr = err.stderr.slice(0, 12000);
            const parts: string[] = [];
            if (stdout) parts.push(stdout);
            if (stderr) parts.push(`[stderr]\n${stderr}`);
            parts.push(
              `[killed: command timed out after ${err.timeoutMs}ms. Long-running servers or watchers must be started in the background (e.g. \`nohup <cmd> >/tmp/server.log 2>&1 &\`) so the command exits cleanly.]`
            );
            return {
              content: parts.join("\n"),
              isError: true,
              stdout,
              stderr,
              exitCode: null,
            };
          }
          throw err;
        }
      }

      case "Read": {
        const filePath = resolvePath(String(input.path ?? ""));
        const offset = Math.max(1, Number(input.offset ?? 1));
        const limit = Math.min(500, Math.max(1, Number(input.limit ?? 250)));

        let rawText: string | null = sandbox.readWorkspaceFile(filePath);
        if (rawText === null) {
          const res = await sandbox.exec(`cat ${shellQuote(filePath)}`, { signal });
          if (res.exitCode !== 0) {
            return {
              content: `Error reading ${filePath}: ${res.stderr || "File not found"}`,
              isError: true,
              stderr: res.stderr,
              filePath,
            };
          }
          rawText = res.stdout;
        }

        const lines = rawText.split("\n");
        const slice = lines.slice(offset - 1, offset - 1 + limit);
        const numbered = slice.map((l, idx) => `${String(offset + idx).padStart(4, " ")} | ${l}`).join("\n");
        const footer =
          offset - 1 + limit < lines.length
            ? `\n... (${lines.length - (offset - 1 + limit)} more lines)`
            : "";

        return {
          content: `${numbered}${footer}`,
          isError: false,
          stdout: `${numbered}${footer}`,
          filePath,
        };
      }

      case "Write": {
        const filePath = resolvePath(String(input.path ?? ""));
        const content = String(input.content ?? "");

        let before = "";
        if (sandbox.isWorkspacePath(filePath)) {
          before = sandbox.readWorkspaceFile(filePath) ?? "";
        } else {
          const prev = await sandbox.exec(`cat ${shellQuote(filePath)} 2>/dev/null || true`, { signal });
          before = prev.stdout;
        }

        await sandbox.writeFileCoherent(filePath, content, signal);

        const diff = computeLineDiff(before, content);
        return {
          content: `Wrote ${content.split("\n").length} lines (${content.length} bytes) to ${filePath}.`,
          isError: false,
          diff,
          filePath,
        };
      }

      case "Edit": {
        const filePath = resolvePath(String(input.path ?? ""));
        const oldStr = String(input.old_string ?? "");
        const newStr = String(input.new_string ?? "");
        const replaceAll = Boolean(input.replace_all);

        let before: string | null = sandbox.readWorkspaceFile(filePath);
        if (before === null) {
          const res = await sandbox.exec(`cat ${shellQuote(filePath)}`, { signal });
          if (res.exitCode !== 0) {
            return {
              content: `Error reading ${filePath} for Edit: ${res.stderr || "File not found"}`,
              isError: true,
              filePath,
            };
          }
          before = res.stdout;
        }

        if (!oldStr) {
          return { content: "Edit error: old_string must not be empty.", isError: true, filePath };
        }

        const occurrences = before.split(oldStr).length - 1;
        if (occurrences === 0) {
          return {
            content: `Edit error: old_string was not found in ${filePath}.`,
            isError: true,
            filePath,
          };
        }
        if (occurrences > 1 && !replaceAll) {
          return {
            content: `Edit error: old_string matched ${occurrences} times in ${filePath}. Provide more surrounding context or set replace_all: true.`,
            isError: true,
            filePath,
          };
        }

        const after = replaceAll ? before.split(oldStr).join(newStr) : before.replace(oldStr, newStr);
        await sandbox.writeFileCoherent(filePath, after, signal);

        const diff = computeLineDiff(before, after);
        return {
          content: `Successfully edited ${filePath} (${replaceAll ? occurrences : 1} replacement${occurrences > 1 && replaceAll ? "s" : ""}).`,
          isError: false,
          diff,
          filePath,
        };
      }

      case "Glob": {
        const pattern = String(input.pattern ?? "*");
        const dir = resolvePath(String(input.path ?? "/workspace"));
        const res = await sandbox.exec(
          `find ${shellQuote(dir)} -maxdepth 5 -name ${shellQuote(pattern)} 2>/dev/null | sort | head -n 200`,
          { signal }
        );
        const out = res.stdout.trim() || "(no matches)";
        return { content: out, isError: false, stdout: out };
      }

      case "Grep": {
        const pattern = String(input.pattern ?? "");
        const dir = resolvePath(String(input.path ?? "/workspace"));
        const res = await sandbox.exec(
          `grep -rnE -- ${shellQuote(pattern)} ${shellQuote(dir)} 2>/dev/null | head -n 150`,
          { signal }
        );
        const out = res.stdout.trim() || "(no matches)";
        return { content: out, isError: false, stdout: out };
      }

      case "LS": {
        const dir = resolvePath(String(input.path ?? "/workspace"));
        const res = await sandbox.exec(`ls -la ${shellQuote(dir)}`, { signal });
        return {
          content: res.stdout || res.stderr,
          isError: res.exitCode !== 0,
          stdout: res.stdout,
          stderr: res.stderr,
          exitCode: res.exitCode,
        };
      }

      default:
        return { content: `Unknown tool: ${name}`, isError: true };
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { content: `Tool error (${name}): ${msg}`, isError: true, stderr: msg };
  }
}
