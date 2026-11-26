import type { DiffLine } from "../types";

export function computeLineDiff(before: string, after: string, contextLines = 2): DiffLine[] {
  const a = before === "" ? [] : before.split("\n");
  const b = after === "" ? [] : after.split("\n");

  // Guard against huge files for LCS DP
  if (a.length * b.length > 250000) {
    const out: DiffLine[] = [];
    for (const line of a.slice(0, 40)) out.push({ kind: "del", text: line });
    for (const line of b.slice(0, 40)) out.push({ kind: "add", text: line });
    return out;
  }

  const m = a.length;
  const n = b.length;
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

  const full: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      full.push({ kind: "ctx", text: a[i] });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      full.push({ kind: "del", text: a[i] });
      i++;
    } else {
      full.push({ kind: "add", text: b[j] });
      j++;
    }
  }
  while (i < m) full.push({ kind: "del", text: a[i++] });
  while (j < n) full.push({ kind: "add", text: b[j++] });

  // Trim unchanged context lines outside the change window
  const keep = new Uint8Array(full.length);
  for (let idx = 0; idx < full.length; idx++) {
    if (full[idx].kind !== "ctx") {
      const start = Math.max(0, idx - contextLines);
      const end = Math.min(full.length - 1, idx + contextLines);
      for (let k = start; k <= end; k++) keep[k] = 1;
    }
  }

  const compact: DiffLine[] = [];
  for (let idx = 0; idx < full.length; idx++) {
    if (keep[idx]) {
      compact.push(full[idx]);
    }
  }
  return compact.slice(0, 120);
}
