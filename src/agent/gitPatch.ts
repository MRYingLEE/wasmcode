import type { WorkspaceFileChange } from "../types";

interface EditOp {
  kind: "ctx" | "del" | "add";
  text: string;
}

function splitLinesKeepMeta(content: string): { lines: string[]; hasTrailingNewline: boolean } {
  if (content === "") return { lines: [], hasTrailingNewline: true };
  const hasTrailingNewline = content.endsWith("\n");
  const stripped = hasTrailingNewline ? content.slice(0, -1) : content;
  return { lines: stripped.split("\n"), hasTrailingNewline };
}

function lcsEditScript(a: string[], b: string[]): EditOp[] {
  const m = a.length;
  const n = b.length;

  // Fallback for very large files to keep UI instant
  if (m * n > 400000) {
    return [
      ...a.map((text): EditOp => ({ kind: "del", text })),
      ...b.map((text): EditOp => ({ kind: "add", text })),
    ];
  }

  const dp: Uint32Array[] = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      if (a[i] === b[j]) {
        dp[i][j] = dp[i + 1][j + 1] + 1;
      } else {
        dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
      }
    }
  }

  const ops: EditOp[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      ops.push({ kind: "ctx", text: a[i] });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      ops.push({ kind: "del", text: a[i++] });
    } else {
      ops.push({ kind: "add", text: b[j++] });
    }
  }
  while (i < m) ops.push({ kind: "del", text: a[i++] });
  while (j < n) ops.push({ kind: "add", text: b[j++] });
  return ops;
}

function buildUnifiedFilePatch(
  relPath: string,
  kind: "added" | "modified" | "deleted",
  beforeText: string,
  afterText: string,
  context = 3
): { patch: string; additions: number; deletions: number } {
  const aMeta = splitLinesKeepMeta(beforeText);
  const bMeta = splitLinesKeepMeta(afterText);
  const ops = lcsEditScript(aMeta.lines, bMeta.lines);

  let additions = 0;
  let deletions = 0;
  for (const op of ops) {
    if (op.kind === "add") additions++;
    else if (op.kind === "del") deletions++;
  }

  const header: string[] = [`diff --git a/${relPath} b/${relPath}`];
  if (kind === "added") {
    header.push("new file mode 100644");
    header.push("--- /dev/null");
    header.push(`+++ b/${relPath}`);
  } else if (kind === "deleted") {
    header.push("deleted file mode 100644");
    header.push(`--- a/${relPath}`);
    header.push("+++ /dev/null");
  } else {
    header.push(`--- a/${relPath}`);
    header.push(`+++ b/${relPath}`);
  }

  // Handle special case: empty added/deleted file
  if (ops.length === 0) {
    return { patch: header.join("\n") + "\n", additions, deletions };
  }

  // Track old/new 1-based line numbers for each op
  const oldLineAt: number[] = [];
  const newLineAt: number[] = [];
  let oldCursor = 1;
  let newCursor = 1;
  for (const op of ops) {
    oldLineAt.push(oldCursor);
    newLineAt.push(newCursor);
    if (op.kind === "ctx") {
      oldCursor++;
      newCursor++;
    } else if (op.kind === "del") {
      oldCursor++;
    } else {
      newCursor++;
    }
  }

  // Identify changed op indices and merge context windows into hunks
  const changedIndices: number[] = [];
  for (let i = 0; i < ops.length; i++) {
    if (ops[i].kind !== "ctx") changedIndices.push(i);
  }
  if (changedIndices.length === 0) {
    // Only trailing newline differed
    if (aMeta.hasTrailingNewline !== bMeta.hasTrailingNewline && aMeta.lines.length > 0) {
      const lastIdx = ops.length - 1;
      const start = Math.max(0, lastIdx - context);
      const hunkLines: string[] = [];
      const oldStart = oldLineAt[start];
      const newStart = newLineAt[start];
      let oldCount = 0;
      let newCount = 0;
      for (let k = start; k < lastIdx; k++) {
        hunkLines.push(" " + ops[k].text);
        oldCount++;
        newCount++;
      }
      const lastLine = ops[lastIdx].text;
      hunkLines.push("-" + lastLine);
      if (!aMeta.hasTrailingNewline) hunkLines.push("\\ No newline at end of file");
      hunkLines.push("+" + lastLine);
      if (!bMeta.hasTrailingNewline) hunkLines.push("\\ No newline at end of file");
      oldCount++;
      newCount++;
      header.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
      header.push(...hunkLines);
      return { patch: header.join("\n") + "\n", additions: 1, deletions: 1 };
    }
    return { patch: "", additions: 0, deletions: 0 };
  }

  const ranges: Array<{ start: number; end: number }> = [];
  for (const idx of changedIndices) {
    const start = Math.max(0, idx - context);
    const end = Math.min(ops.length - 1, idx + context);
    const prev = ranges[ranges.length - 1];
    if (prev && start <= prev.end + 1) {
      prev.end = Math.max(prev.end, end);
    } else {
      ranges.push({ start, end });
    }
  }

  const out = [...header];
  for (const { start, end } of ranges) {
    let oldCount = 0;
    let newCount = 0;
    const hunkLines: string[] = [];

    for (let k = start; k <= end; k++) {
      const op = ops[k];
      if (op.kind === "ctx") {
        hunkLines.push(" " + op.text);
        oldCount++;
        newCount++;
        if (k === ops.length - 1 && !aMeta.hasTrailingNewline && !bMeta.hasTrailingNewline) {
          hunkLines.push("\\ No newline at end of file");
        }
      } else if (op.kind === "del") {
        hunkLines.push("-" + op.text);
        oldCount++;
        if (oldLineAt[k] === aMeta.lines.length && !aMeta.hasTrailingNewline) {
          hunkLines.push("\\ No newline at end of file");
        }
      } else {
        hunkLines.push("+" + op.text);
        newCount++;
        if (newLineAt[k] === bMeta.lines.length && !bMeta.hasTrailingNewline) {
          hunkLines.push("\\ No newline at end of file");
        }
      }
    }

    const oldStart = oldCount === 0 ? 0 : oldLineAt[start];
    const newStart = newCount === 0 ? 0 : newLineAt[start];
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    out.push(...hunkLines);
  }

  return {
    patch: out.join("\n") + "\n",
    additions,
    deletions,
  };
}

export function computeWorkspaceChanges(
  baseline: Record<string, string>,
  current: Record<string, string>
): WorkspaceFileChange[] {
  const allPaths = Array.from(new Set([...Object.keys(baseline), ...Object.keys(current)])).sort();
  const changes: WorkspaceFileChange[] = [];

  for (const relPath of allPaths) {
    const hasBefore = Object.prototype.hasOwnProperty.call(baseline, relPath);
    const hasAfter = Object.prototype.hasOwnProperty.call(current, relPath);
    const beforeText = hasBefore ? baseline[relPath] : "";
    const afterText = hasAfter ? current[relPath] : "";

    if (hasBefore && hasAfter && beforeText === afterText) continue;

    const kind = !hasBefore ? "added" : !hasAfter ? "deleted" : "modified";
    const { patch, additions, deletions } = buildUnifiedFilePatch(
      relPath,
      kind,
      beforeText,
      afterText
    );
    if (!patch) continue;

    changes.push({
      path: relPath,
      guestPath: `/workspace/${relPath}`,
      kind,
      additions,
      deletions,
      patch,
      beforeText,
      afterText,
    });
  }

  return changes;
}

export function buildGitPatch(changes: WorkspaceFileChange[]): string {
  return changes.map((c) => c.patch).join("");
}
