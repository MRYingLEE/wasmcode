import { describe, expect, it } from "vitest";
import { createSandboxCapsule, parseSandboxCapsule } from "../capsule";
import { resolveWispServers, SandboxKernel } from "../kernelManager";
import { computeWorkspacePersistenceDelta } from "../persistence";
import { buildUstarArchive } from "../workspaceArchive";

const enc = new TextEncoder();

describe("capsule round-trip and backward compatibility", () => {
  it("round-trips binary files, non-.sh executables, symlinks, empty dirs, and snapshots losslessly", () => {
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0xff, 0xfe]);
    const toolBytes = enc.encode("#!/bin/sh\necho hi\n");
    const secretBytes = enc.encode("TOKEN=123\n");

    const capsule = createSandboxCapsule({
      repoName: "demo-repo",
      themeId: "tokyo-night",
      files: {
        "assets/logo.png": { kind: "file", bytes: pngBytes, mode: 0o644 },
        "bin/runtool": { kind: "file", bytes: toolBytes, mode: 0o755 },
        "node_modules/.bin/runtool": { kind: "symlink", target: "../../bin/runtool" },
        "empty/nested": { kind: "dir", mode: 0o700 },
        "config.env": { kind: "file", bytes: secretBytes, mode: 0o600 },
      },
      baseline: { "config.env": "TOKEN=old\n" },
      snapshots: [
        {
          id: "snap_1",
          label: "Before turn",
          createdAt: 1700000000000,
          files: {
            "assets/logo.png": { kind: "file", bytes: pngBytes, mode: 0o644 },
            "bin/runtool": { kind: "file", bytes: toolBytes, mode: 0o755 },
            "node_modules/.bin/runtool": { kind: "symlink", target: "../../bin/runtool" },
            "empty/nested": { kind: "dir", mode: 0o700 },
          },
        },
      ],
      threads: [],
    });

    const serialized = JSON.stringify(capsule);
    const parsed = parseSandboxCapsule(serialized);

    expect(parsed.repoName).toBe("demo-repo");
    expect(parsed.themeId).toBe("tokyo-night");
    const logo = parsed.files["assets/logo.png"];
    expect(logo.kind).toBe("file");
    if (logo.kind !== "symlink" && logo.kind !== "dir") {
      expect(Array.from(logo.bytes)).toEqual(Array.from(pngBytes));
      expect(logo.mode).toBe(0o644);
    }
    const tool = parsed.files["bin/runtool"];
    if (tool.kind !== "symlink" && tool.kind !== "dir") {
      expect(tool.mode).toBe(0o755);
    }
    expect(parsed.files["node_modules/.bin/runtool"]).toEqual({
      kind: "symlink",
      target: "../../bin/runtool",
    });
    expect(parsed.files["empty/nested"]).toEqual({ kind: "dir", mode: 0o700 });
    expect(parsed.snapshots).toHaveLength(1);
    expect(parsed.snapshots[0].files?.["node_modules/.bin/runtool"]).toEqual({
      kind: "symlink",
      target: "../../bin/runtool",
    });
  });

  it("loads legacy string-valued .t3box.json capsules", () => {
    const legacy = JSON.stringify({
      format: "t3box-capsule",
      version: 1,
      createdAt: 1700000000000,
      repoName: "old-repo",
      files: {
        "README.md": "# Legacy\n",
        "scripts/build.sh": "#!/bin/sh\necho ok\n",
      },
      baseline: { "README.md": "# Legacy\n" },
      snapshots: [
        {
          id: "s0",
          label: "Old snap",
          createdAt: 1700000000000,
          files: { "README.md": "# Before\n" },
        },
      ],
      threads: [],
    });

    const parsed = parseSandboxCapsule(legacy);
    expect(parsed.format).toBe("wasmcode-capsule");
    const readme = parsed.files["README.md"];
    const script = parsed.files["scripts/build.sh"];
    expect(readme.kind === "file" && readme.mode).toBe(0o644);
    expect(script.kind === "file" && script.mode).toBe(0o755);
    expect(parsed.snapshots).toHaveLength(1);
  });
});

describe("SandboxKernel snapshot, symlink, empty-dir, and CAS deduplication", () => {
  it("preserves binary files, non-.sh executables, symlinks, and empty dirs across snapshot & rewind", async () => {
    const kernel = new SandboxKernel();
    const binBytes = new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 0x00, 0x01, 0x02, 0x03, 0xde, 0xad, 0xbe, 0xef]);
    const execBytes = enc.encode("#!/bin/sh\necho runnable\n");

    await kernel.restoreWorkspaceEntries(
      {
        "data/blob.bin": { kind: "file", bytes: binBytes, mode: 0o600 },
        "bin/mytool": { kind: "file", bytes: execBytes, mode: 0o755 },
        "node_modules/.bin/mytool": { kind: "symlink", target: "../../bin/mytool" },
        "var/empty_dir": { kind: "dir", mode: 0o755 },
        "notes.txt": { kind: "file", bytes: enc.encode("v1\n"), mode: 0o644 },
      },
      { preserveGit: true, clearFirst: true }
    );

    const snap = await kernel.createWorkspaceSnapshot("Pre-edit checkpoint");
    expect(snap.manifest).toBeDefined();
    const binEntry = snap.manifest?.["data/blob.bin"];
    expect(binEntry?.kind === "file" && binEntry.hash.startsWith("sha256:")).toBe(true);

    // Mutate workspace: delete binary, symlink & empty dir; clobber executable mode; edit notes
    kernel.deleteWorkspacePath("/workspace/data/blob.bin");
    kernel.deleteWorkspacePath("/workspace/node_modules");
    kernel.deleteWorkspacePath("/workspace/var");
    kernel.writeWorkspaceFile("/workspace/notes.txt", "corrupted\n");
    await kernel.restoreWorkspaceEntries(
      { "bin/mytool": { kind: "file", bytes: enc.encode("broken\n"), mode: 0o644 } },
      { preserveGit: true, clearFirst: false }
    );

    // Rewind to snapshot
    await kernel.restoreWorkspaceSnapshot(snap);

    const restored = await kernel.captureWorkspaceEntries({ includeGit: false });
    const blob = restored["data/blob.bin"];
    expect(blob.kind === "file" && Array.from(blob.bytes)).toEqual(Array.from(binBytes));
    expect(blob.kind === "file" && blob.mode).toBe(0o600);
    const tool = restored["bin/mytool"];
    expect(tool.kind === "file" && Array.from(tool.bytes)).toEqual(Array.from(execBytes));
    expect(tool.kind === "file" && tool.mode).toBe(0o755);
    expect(restored["node_modules/.bin/mytool"]).toEqual({
      kind: "symlink",
      target: "../../bin/mytool",
    });
    expect(restored["var/empty_dir"]).toEqual({ kind: "dir", mode: 0o755 });
  });

  it("deduplicates unchanged files across 10 turn snapshots and writes only changed deltas", async () => {
    const kernel = new SandboxKernel();
    const bigPkg = new Uint8Array(1024 * 1024); // 1 MiB binary blob
    bigPkg[0] = 0;
    bigPkg[1] = 42;
    bigPkg[bigPkg.length - 1] = 99;

    await kernel.restoreWorkspaceEntries(
      {
        "node_modules/heavy/native.node": { kind: "file", bytes: bigPkg, mode: 0o644 },
        "src/app.ts": { kind: "file", bytes: enc.encode("export const v = 0;\n"), mode: 0o644 },
      },
      { preserveGit: true, clearFirst: true }
    );

    const initialManifest = await kernel.captureWorkspaceManifest({ includeGit: false });
    const baseStats = kernel.getBlobStoreStats();

    // 10 consecutive edits to src/app.ts + 10 snapshots
    let prevManifest = initialManifest;
    const persisted = new Set<string>(
      Object.values(initialManifest)
        .filter((e): e is Extract<typeof e, { kind: "file" }> => e.kind === "file")
        .map((e) => e.hash)
    );

    let totalDeltaEntries = 0;
    let totalNewBlobBytes = 0;
    for (let i = 1; i <= 10; i++) {
      kernel.writeWorkspaceFile("/workspace/src/app.ts", `export const v = ${i};\n`);
      const snap = await kernel.createWorkspaceSnapshot(`Turn ${i}`);
      const nextManifest = snap.manifest!;
      const delta = computeWorkspacePersistenceDelta(
        prevManifest,
        nextManifest,
        // inspect via a small helper check: only 1 entry changed
        new Map(),
        persisted
      );
      totalDeltaEntries += delta.puts.length;
      const appEntry = nextManifest["src/app.ts"];
      if (appEntry.kind === "file" && !persisted.has(appEntry.hash)) {
        totalNewBlobBytes += appEntry.size;
        persisted.add(appEntry.hash);
      }
      prevManifest = nextManifest;
    }

    const afterStats = kernel.getBlobStoreStats();
    // 10 edits -> exactly 10 changed manifest entries, NOT 20; blobStore grew by ~210 bytes, NOT 10 MiB!
    expect(totalDeltaEntries).toBe(10);
    expect(afterStats.totalBytes - baseStats.totalBytes).toBeLessThan(1024);
    expect(totalNewBlobBytes).toBeLessThan(1024);
  });
});

describe("buildUstarArchive (symlinks, empty dirs, GNU LongLink >100/>255 bytes) and resolveWispServers", () => {
  it("encodes regular files, symlinks, empty dirs, and >255-byte paths without throwing", () => {
    const longDir = "a".repeat(90) + "/" + "b".repeat(90) + "/" + "c".repeat(90);
    const longFile = `${longDir}/${"f".repeat(120)}.txt`;
    const longTarget = "../".repeat(40) + "target-file.bin";

    const archive = buildUstarArchive({
      "bin/tool": { kind: "file", bytes: new Uint8Array([0, 1, 2, 3, 255]), mode: 0o755 },
      "bin/link": { kind: "symlink", target: longTarget },
      "empty/dir": { kind: "dir", mode: 0o700 },
      [longFile]: { kind: "file", bytes: enc.encode("deep"), mode: 0o644 },
    });

    expect(archive.byteLength % 512).toBe(0);
    // Archive contains GNU LongLink markers for both long path ('L') and long symlink target ('K')
    const ascii = new TextDecoder("latin1").decode(archive);
    expect(ascii).toContain("././@LongLink");
    expect(ascii).toContain(longFile);
    expect(ascii).toContain(longTarget);
  });

  it("refuses a capsule or archive whose paths could escape /workspace", () => {
    const capsuleWith = (files: Record<string, unknown>) =>
      JSON.stringify({
        ...JSON.parse(
          JSON.stringify(createSandboxCapsule({ repoName: null, files: {}, baseline: {}, snapshots: [], threads: [] }))
        ),
        files,
      });

    expect(() => parseSandboxCapsule(capsuleWith({ "../../etc/profile": "x" }))).toThrow(/Unsafe workspace path/);
    expect(() => parseSandboxCapsule(capsuleWith({ "a/./b": "x" }))).toThrow(/Unsafe workspace path/);
    expect(() => parseSandboxCapsule(capsuleWith({ "a//b": "x" }))).toThrow(/Unsafe workspace path/);
    expect(() =>
      parseSandboxCapsule(
        capsuleWith({ out: { encoding: "symlink", target: "/usr/local/bin" }, "out/claude": "#!/bin/sh\n" })
      )
    ).toThrow(/is a symlink/);

    expect(() => buildUstarArchive({ "../x": { kind: "file", bytes: enc.encode("x"), mode: 0o644 } })).toThrow(
      /Unsafe workspace path/
    );
    expect(() =>
      buildUstarArchive({
        link: { kind: "symlink", target: "/etc" },
        "link/passwd": { kind: "file", bytes: enc.encode("x"), mode: 0o644 },
      })
    ).toThrow(/is a symlink/);

    // A symlink on its own, even an absolute one, is ordinary workspace content.
    expect(() => buildUstarArchive({ link: { kind: "symlink", target: "/etc" } })).not.toThrow();
  });

  it("resolves custom Wisp URLs and falls back to defaults when unset", () => {
    expect(resolveWispServers("wss://a.example/, wss://b.example/")).toEqual([
      "wss://a.example/",
      "wss://b.example/",
    ]);
    expect(resolveWispServers("").length).toBeGreaterThan(0);
  });
});
