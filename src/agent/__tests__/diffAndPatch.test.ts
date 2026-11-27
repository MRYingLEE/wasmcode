import { describe, expect, it } from "vitest";
import { computeLineDiff } from "../diff";
import { buildGitPatch, computeWorkspaceChanges } from "../gitPatch";

describe("computeLineDiff", () => {
  it("computes additions, deletions, and trimmed context", () => {
    const before = ["l1", "l2", "l3", "l4", "old", "l6", "l7", "l8", "l9"].join("\n");
    const after = ["l1", "l2", "l3", "l4", "new", "l6", "l7", "l8", "l9"].join("\n");
    const diff = computeLineDiff(before, after, 1);

    expect(diff).toEqual([
      { kind: "ctx", text: "l4" },
      { kind: "del", text: "old" },
      { kind: "add", text: "new" },
      { kind: "ctx", text: "l6" },
    ]);
  });

  it("handles empty to non-empty and identical inputs", () => {
    expect(computeLineDiff("same\nline", "same\nline")).toEqual([]);
    expect(computeLineDiff("", "alpha\nbeta")).toEqual([
      { kind: "add", text: "alpha" },
      { kind: "add", text: "beta" },
    ]);
  });
});

describe("computeWorkspaceChanges and buildGitPatch", () => {
  it("generates git-apply patches for added, modified, and deleted files", () => {
    const baseline = {
      "keep.txt": "unchanged\n",
      "edit.py": "a = 1\nb = 2\nc = 3\n",
      "drop.txt": "bye\n",
    };
    const current = {
      "keep.txt": "unchanged\n",
      "edit.py": "a = 1\nb = 42\nc = 3\n",
      "new.txt": "hello\nworld\n",
    };

    const changes = computeWorkspaceChanges(baseline, current);
    expect(changes.map((c) => [c.path, c.kind, c.additions, c.deletions])).toEqual([
      ["drop.txt", "deleted", 0, 1],
      ["edit.py", "modified", 1, 1],
      ["new.txt", "added", 2, 0],
    ]);

    const patch = buildGitPatch(changes);
    expect(patch).toContain("diff --git a/drop.txt b/drop.txt\ndeleted file mode 100644");
    expect(patch).toContain("diff --git a/edit.py b/edit.py");
    expect(patch).toContain("-b = 2\n+b = 42");
    expect(patch).toContain("diff --git a/new.txt b/new.txt\nnew file mode 100644");
    expect(patch).toContain("@@ -0,0 +1,2 @@\n+hello\n+world");
  });

  it("handles trailing-newline-only changes cleanly", () => {
    const changes = computeWorkspaceChanges(
      { "noeol.txt": "hello" },
      { "noeol.txt": "hello\n" }
    );
    expect(changes).toHaveLength(1);
    expect(changes[0].patch).toContain("\\ No newline at end of file");
  });
});
