import { IDBFactory } from "fake-indexeddb";
import { MemoryFs } from "unkernel/web";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { WorkspaceEntry } from "../../types";
import { SandboxKernel } from "../kernelManager";
import {
  _resetDbConnectionForTests,
  DB_NAME,
  DB_VERSION,
  STORE_BLOBS,
  STORE_SNAPSHOTS,
  STORE_WS_ENTRIES,
} from "../persistence";
import {
  MAX_PERSISTED_SNAPSHOTS,
  WorkspaceStorage,
  type RestoreExecutor,
} from "../workspaceStorage";

const enc = new TextEncoder();

/**
 * Wrap `indexedDB.open` so that `readwrite` transaction `oncomplete` callbacks can be delayed,
 * reproducing slow browser IndexedDB commits without modifying production code.
 */
function installSlowIdb(delayMs: number) {
  const base = new IDBFactory();
  let slowNextWrites = 0;
  let slowedCount = 0;

  const origOpen = base.open.bind(base);
  base.open = ((name: string, version?: number) => {
    const req = version !== undefined ? origOpen(name, version) : origOpen(name);
    const origSetOnSuccess =
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Object.getPrototypeOf(req)), "onsuccess") ??
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(req), "onsuccess");

    const wrapDb = (db: IDBDatabase) => {
      if ((db as unknown as { __slowWrapped?: boolean }).__slowWrapped) return;
      (db as unknown as { __slowWrapped?: boolean }).__slowWrapped = true;
      const origTx = db.transaction.bind(db);
      db.transaction = ((
        storeNames: string | Iterable<string>,
        mode?: IDBTransactionMode,
        options?: IDBTransactionOptions
      ) => {
        const tx = origTx(storeNames, mode, options);
        if (mode === "readwrite" && slowNextWrites > 0) {
          slowNextWrites--;
          slowedCount++;
          let savedCb: ((this: IDBTransaction, ev: Event) => unknown) | null = null;
          Object.defineProperty(tx, "oncomplete", {
            configurable: true,
            get() {
              return savedCb;
            },
            set(cb: ((this: IDBTransaction, ev: Event) => unknown) | null) {
              savedCb = cb
                ? function (this: IDBTransaction, ev: Event) {
                    setTimeout(() => {
                      cb.call(this, ev);
                    }, delayMs);
                  }
                : null;
            },
          });
        }
        return tx;
      }) as typeof db.transaction;
    };

    let userCb: ((this: IDBOpenDBRequest, ev: Event) => unknown) | null = null;
    Object.defineProperty(req, "onsuccess", {
      configurable: true,
      get() {
        return userCb;
      },
      set(cb: ((this: IDBOpenDBRequest, ev: Event) => unknown) | null) {
        userCb = cb
          ? function (this: IDBOpenDBRequest, ev: Event) {
              wrapDb(this.result);
              return cb.call(this, ev);
            }
          : null;
        if (origSetOnSuccess?.set) {
          origSetOnSuccess.set.call(req, userCb);
        }
      },
    });
    return req;
  }) as typeof base.open;

  return {
    factory: base,
    slowNext(count: number) {
      slowNextWrites = count;
    },
    getSlowedCount() {
      return slowedCount;
    },
  };
}

async function readAllIdbBlobKeys(): Promise<string[]> {
  return await new Promise<string[]>((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onsuccess = () => {
      const db = req.result;
      const tx = db.transaction(STORE_BLOBS, "readonly");
      const kReq = tx.objectStore(STORE_BLOBS).getAllKeys();
      tx.oncomplete = () => {
        db.close();
        resolve(kReq.result as string[]);
      };
      tx.onerror = () => {
        db.close();
        reject(tx.error);
      };
    };
    req.onerror = () => reject(req.error);
  });
}

async function readAllIdbReferencedHashes(): Promise<Set<string>> {
  return await new Promise<Set<string>>((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onsuccess = () => {
      const db = req.result;
      const tx = db.transaction([STORE_WS_ENTRIES, STORE_SNAPSHOTS], "readonly");
      const wsReq = tx.objectStore(STORE_WS_ENTRIES).getAll();
      const snapReq = tx.objectStore(STORE_SNAPSHOTS).getAll();
      tx.oncomplete = () => {
        const refs = new Set<string>();
        for (const e of (wsReq.result as Array<{ kind: string; hash?: string }>) ?? []) {
          if (e.kind === "file" && e.hash) refs.add(e.hash);
        }
        for (const s of (snapReq.result as Array<{ manifest?: Record<string, { kind: string; hash?: string }> }>) ?? []) {
          if (!s.manifest) continue;
          for (const e of Object.values(s.manifest)) {
            if (e.kind === "file" && e.hash) refs.add(e.hash);
          }
        }
        db.close();
        resolve(refs);
      };
      tx.onerror = () => {
        db.close();
        reject(tx.error);
      };
    };
    req.onerror = () => reject(req.error);
  });
}

/** Canonical comparison fingerprint of a WorkspaceEntry map */
function fingerprintEntries(entries: Record<string, WorkspaceEntry>): string {
  const keys = Object.keys(entries).sort();
  return keys
    .map((k) => {
      const e = entries[k];
      if (e.kind === "dir") return `D:${k}:${e.mode.toString(8)}`;
      if (e.kind === "symlink") return `L:${k}:${e.target}`;
      const hex = Array.from(e.bytes)
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");
      return `F:${k}:${e.mode.toString(8)}:${hex}`;
    })
    .join("\n");
}

function cloneModel(m: Record<string, WorkspaceEntry>): Record<string, WorkspaceEntry> {
  const out: Record<string, WorkspaceEntry> = {};
  for (const [k, v] of Object.entries(m)) {
    if (v.kind === "file") {
      out[k] = { kind: "file", bytes: new Uint8Array(v.bytes), mode: v.mode };
    } else if (v.kind === "symlink") {
      out[k] = { kind: "symlink", target: v.target };
    } else {
      out[k] = { kind: "dir", mode: v.mode };
    }
  }
  return out;
}

/** Deterministic Mulberry32 PRNG */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("WorkspaceStorage concurrency, serialization, cache generation & randomized model", () => {
  beforeEach(async () => {
    await _resetDbConnectionForTests();
  });

  afterEach(async () => {
    await _resetDbConnectionForTests();
  });

  it("does not leave a phantom file when a second flush overlaps a slow first flush", async () => {
    const slow = installSlowIdb(40);
    (globalThis as unknown as { indexedDB: IDBFactory }).indexedDB = slow.factory;

    const kernel1 = new SandboxKernel();
    await kernel1.hydrateFromPersistence();
    await kernel1.restoreWorkspaceEntries(
      { "keep.txt": { kind: "file", bytes: enc.encode("v0"), mode: 0o644 } },
      { preserveGit: false, clearFirst: true }
    );
    await kernel1.flushWorkspaceToIdb();

    // Create temp file (M1) and start slow Flush A without awaiting
    slow.slowNext(1);
    kernel1.writeWorkspaceFile("/workspace/phantom.txt", "temp-file-during-npm-install");
    const flushA = kernel1.flushWorkspaceToIdb();

    // Yield enough for Flush A to enter IndexedDB write
    await new Promise((r) => setTimeout(r, 10));

    // Delete temp file (M2 == M0) and start Flush B while Flush A is still in flight
    kernel1.deleteWorkspacePath("/workspace/phantom.txt");
    const flushB = kernel1.flushWorkspaceToIdb();

    await Promise.all([flushA, flushB]);
    expect(slow.getSlowedCount()).toBe(1);

    // Reload into a fresh SandboxKernel
    await _resetDbConnectionForTests();
    const kernel2 = new SandboxKernel();
    await kernel2.hydrateFromPersistence();

    expect(kernel2.readWorkspaceFile("/workspace/keep.txt")).toBe("v0");
    expect(kernel2.readWorkspaceFile("/workspace/phantom.txt")).toBeNull();
  });

  it("pins snapshot blobs immediately so snapshot -> immediate edit -> flush -> reload -> restore succeeds", async () => {
    (globalThis as unknown as { indexedDB: IDBFactory }).indexedDB = new IDBFactory();

    const memFs1 = new MemoryFs();
    const storage1 = new WorkspaceStorage({ memFs: memFs1, debounceMs: 5 });
    await storage1.hydrate();
    storage1.writeWorkspaceFile("/workspace/app.ts", "export const v = 'before-edit';\n");
    await storage1.flushToIdb();

    // Take snapshot (pins & persists atomically), immediately edit same file and flush
    const snap = await storage1.createSnapshot("Pre-edit");
    storage1.writeWorkspaceFile("/workspace/app.ts", "export const v = 'after-edit-1';\n");
    const f1 = storage1.flushToIdb();
    storage1.writeWorkspaceFile("/workspace/app.ts", "export const v = 'after-edit-2';\n");
    const f2 = storage1.flushToIdb();
    const gc = storage1.collectGarbage();
    await Promise.all([f1, f2, gc]);
    storage1.dispose();

    // Reload into a brand-new WorkspaceStorage & MemoryFs
    await _resetDbConnectionForTests();
    const memFs2 = new MemoryFs();
    const storage2 = new WorkspaceStorage({ memFs: memFs2, debounceMs: 5 });
    const hydrated = await storage2.hydrate();
    expect(hydrated.restored).toBe(true);
    expect(storage2.readWorkspaceFile("/workspace/app.ts")).toBe("export const v = 'after-edit-2';\n");

    const reloadedSnap = storage2.getSnapshots().find((s) => s.id === snap.id);
    expect(reloadedSnap).toBeDefined();

    await storage2.restoreSnapshot(reloadedSnap!);
    expect(storage2.readWorkspaceFile("/workspace/app.ts")).toBe("export const v = 'before-edit';\n");
    storage2.dispose();
  });

  it("holds off flushes triggered mid-restore so reload never sees a half-swapped workspace", async () => {
    (globalThis as unknown as { indexedDB: IDBFactory }).indexedDB = new IDBFactory();

    const memFs1 = new MemoryFs();
    const storage1 = new WorkspaceStorage({ memFs: memFs1, debounceMs: 5 });
    await storage1.hydrate();
    storage1.writeWorkspaceFile("/workspace/origA.txt", "original-A");
    storage1.writeWorkspaceFile("/workspace/origB.txt", "original-B");
    await storage1.flushToIdb();

    let midRestoreFlush: Promise<unknown> | null = null;

    // Executor simulates Phase 2/3 same-FS swap: moves live entries into .wc-bak-sim,
    // triggers BOTH a direct flush AND a debounced schedulePersist while /workspace is empty/half-swapped!
    const midSwapExecutor: RestoreExecutor = async ({ entries }) => {
      memFs1.mkdirp("/.wc-bak-sim");
      memFs1.rename("/origA.txt", "/.wc-bak-sim/origA.txt");
      memFs1.rename("/origB.txt", "/.wc-bak-sim/origB.txt");

      // Fire direct flush & debounced persist RIGHT in the middle of the swap
      midRestoreFlush = storage1.flushToIdb();
      storage1.schedulePersist();
      await new Promise((r) => setTimeout(r, 25));

      // Finish applying target entries and clean up backup
      for (const [relPath, entry] of Object.entries(entries)) {
        if (entry.kind === "file") {
          memFs1.writeFile("/" + relPath, new Uint8Array(entry.bytes), { mode: entry.mode });
        }
      }
      memFs1.rm("/.wc-bak-sim", { recursive: true, force: true });
    };

    await storage1.restoreEntries(
      {
        "newA.txt": { kind: "file", bytes: enc.encode("restored-A"), mode: 0o644 },
        "newB.txt": { kind: "file", bytes: enc.encode("restored-B"), mode: 0o644 },
      },
      { preserveGit: true, clearFirst: true },
      midSwapExecutor
    );
    await midRestoreFlush;
    storage1.dispose();

    // Reload into a fresh WorkspaceStorage: MUST have complete restored state, NEVER empty/partial!
    await _resetDbConnectionForTests();
    const memFs2 = new MemoryFs();
    const storage2 = new WorkspaceStorage({ memFs: memFs2, debounceMs: 5 });
    await storage2.hydrate();
    expect(storage2.readWorkspaceFile("/workspace/newA.txt")).toBe("restored-A");
    expect(storage2.readWorkspaceFile("/workspace/newB.txt")).toBe("restored-B");
    expect(storage2.readWorkspaceFile("/workspace/origA.txt")).toBeNull();
    expect(storage2.readWorkspaceFile("/workspace/origB.txt")).toBeNull();
    storage2.dispose();
  });

  it("fails loudly on missing blobs and refuses to cache stale hashes after same-size concurrent rewrites", async () => {
    (globalThis as unknown as { indexedDB: IDBFactory }).indexedDB = new IDBFactory();

    const memFs = new MemoryFs();
    const storage = new WorkspaceStorage({ memFs, debounceMs: 5000 });
    await storage.hydrate();

    // 1) Missing blob in materializeManifestSync and ingestAndPersistSnapshots must THROW loudly
    expect(() =>
      storage.materializeManifestSync({
        "gone.bin": { kind: "file", hash: "sha256:0000deadbeef", size: 4, mode: 0o644 },
      })
    ).toThrow(/Missing 1 content blob/);

    await expect(
      storage.ingestAndPersistSnapshots([
        {
          id: "snap_dangling",
          label: "Dangling",
          createdAt: Date.now(),
          manifest: {
            "gone.bin": { kind: "file", hash: "sha256:0000deadbeef", size: 4, mode: 0o644 },
          },
        },
      ])
    ).rejects.toThrow(/missing 1 content blob/i);

    // 2) Same-size rewrite during async SHA-256 hashing must NOT poison manifestCache
    storage.writeWorkspaceFile("/workspace/race.txt", "AAAA");
    const origDigest = globalThis.crypto.subtle.digest.bind(globalThis.crypto.subtle);
    let injected = false;
    globalThis.crypto.subtle.digest = (async (alg: AlgorithmIdentifier, data: BufferSource) => {
      const res = await origDigest(alg, data);
      if (!injected) {
        injected = true;
        // Same-size rewrite ("AAAA" -> "BBBB") in the SAME millisecond right while SHA-256 awaits!
        storage.writeWorkspaceFile("/workspace/race.txt", "BBBB");
      }
      return res;
    }) as typeof globalThis.crypto.subtle.digest;

    try {
      await storage.flushToIdb();
      // Subsequent flush MUST see "BBBB" (NOT cached "AAAA"!)
      await storage.flushToIdb();
    } finally {
      globalThis.crypto.subtle.digest = origDigest;
    }

    storage.dispose();

    await _resetDbConnectionForTests();
    const memFsReload = new MemoryFs();
    const storageReload = new WorkspaceStorage({ memFs: memFsReload });
    await storageReload.hydrate();
    expect(storageReload.readWorkspaceFile("/workspace/race.txt")).toBe("BBBB");
    storageReload.dispose();
  });

  it("passes a 2,500-op randomized model test with overlapping async ops, reloads, snapshots, and GC bounds", async () => {
    const envSeed = (
      globalThis as unknown as { process?: { env?: Record<string, string | undefined> } }
    ).process?.env?.WASMCODE_MODEL_SEED;
    const parsedSeed = envSeed ? Number.parseInt(envSeed, envSeed.startsWith("0x") ? 16 : 10) : NaN;
    const SEED = Number.isFinite(parsedSeed) ? parsedSeed >>> 0 : 0x5eed2026;
    const TOTAL_STEPS = 2500;
    const rand = mulberry32(SEED);

    const idbFactory = new IDBFactory();
    (globalThis as unknown as { indexedDB: IDBFactory }).indexedDB = idbFactory;

    const FILE_POOL = [
      "a.txt",
      "b.txt",
      "src/index.ts",
      "src/util.ts",
      "bin/tool",
      "data/blob.bin",
      "pkg/sub/deep.json",
      "notes.md",
    ];
    const SYMLINK_POOL = ["links/l1", "links/l2"];
    const EMPTY_DIR_POOL = ["empty_a", "empty_b"];

    let memFs = new MemoryFs();
    let storage = new WorkspaceStorage({ memFs, debounceMs: 5000 });
    await storage.hydrate();
    storage.clearMemFsOnly();
    await storage.flushToIdb();

    // Plain in-memory reference model
    let model: Record<string, WorkspaceEntry> = {};
    const snapshotModels = new Map<string, Record<string, WorkspaceEntry>>();
    let pendingAsync: Array<Promise<unknown>> = [];
    let currentStep = 0;
    let currentOp = "init";

    const removeEmptyAncestorsIfPopulated = (path: string) => {
      const parts = path.split("/");
      for (let i = 1; i < parts.length; i++) {
        const ancestor = parts.slice(0, i).join("/");
        if (model[ancestor]?.kind === "dir") {
          delete model[ancestor];
        }
      }
    };

    const pick = <T>(arr: T[]): T => arr[Math.floor(rand() * arr.length)];
    const drainPending = async () => {
      const batch = pendingAsync;
      pendingAsync = [];
      await Promise.all(batch);
    };

    try {
      for (let step = 1; step <= TOTAL_STEPS; step++) {
        currentStep = step;
        const r = rand();

        if (r < 0.28) {
          // Write text or binary file
          currentOp = "write";
          const rel = pick(FILE_POOL);
          const isBin = rel.endsWith(".bin") || rand() < 0.25;
          const mode = rel.startsWith("bin/") ? 0o755 : 0o644;
          let bytes: Uint8Array;
          if (isBin) {
            const len = 8 + Math.floor(rand() * 48);
            bytes = new Uint8Array(len);
            bytes[0] = 0; // force NUL byte
            for (let i = 1; i < len; i++) bytes[i] = Math.floor(rand() * 256);
            storage.writeWorkspaceBytes("/workspace/" + rel, bytes, mode);
          } else {
            const text = `step=${step};v=${Math.floor(rand() * 10000)};${"x".repeat(Math.floor(rand() * 20))}`;
            bytes = enc.encode(text);
            storage.writeWorkspaceFile("/workspace/" + rel, text, mode);
          }
          removeEmptyAncestorsIfPopulated(rel);
          model[rel] = { kind: "file", bytes: new Uint8Array(bytes), mode };
        } else if (r < 0.42) {
          // Delete random existing path
          currentOp = "delete";
          const keys = Object.keys(model);
          if (keys.length > 0) {
            const rel = pick(keys);
            storage.deleteWorkspacePath("/workspace/" + rel);
            delete model[rel];
            // If deleting left a parent dir empty, MemoryFs keeps that empty dir!
            // Sync model's empty dirs from parent directories if all siblings are gone
            const parts = rel.split("/");
            for (let depth = parts.length - 1; depth >= 1; depth--) {
              const parent = parts.slice(0, depth).join("/");
              const hasChild = Object.keys(model).some((k) => k.startsWith(parent + "/"));
              if (!hasChild && !model[parent]) {
                const st = memFs.exists("/" + parent) ? memFs.stat("/" + parent) : null;
                if (st && st.type === "dir") {
                  model[parent] = { kind: "dir", mode: ((st.mode ?? 0o755) & 0o7777) || 0o755 };
                }
              }
            }
          }
        } else if (r < 0.52) {
          // Rename an existing file to another slot in the same directory (or root)
          currentOp = "rename";
          const fileKeys = Object.keys(model).filter((k) => model[k].kind === "file");
          if (fileKeys.length > 0) {
            const from = pick(fileKeys);
            const to = pick(["a.txt", "b.txt", "notes.md"]);
            if (from !== to && (!model[to] || model[to].kind === "file")) {
              storage.renameWorkspacePath("/workspace/" + from, "/workspace/" + to);
              model[to] = model[from];
              delete model[from];
              const parts = from.split("/");
              for (let depth = parts.length - 1; depth >= 1; depth--) {
                const parent = parts.slice(0, depth).join("/");
                const hasChild = Object.keys(model).some((k) => k.startsWith(parent + "/"));
                if (!hasChild && !model[parent]) {
                  const st = memFs.exists("/" + parent) ? memFs.stat("/" + parent) : null;
                  if (st && st.type === "dir") {
                    model[parent] = { kind: "dir", mode: ((st.mode ?? 0o755) & 0o7777) || 0o755 };
                  }
                }
              }
            }
          }
        } else if (r < 0.62) {
          // chmod an existing file
          currentOp = "chmod";
          const fileKeys = Object.keys(model).filter((k) => model[k].kind === "file");
          if (fileKeys.length > 0) {
            const rel = pick(fileKeys);
            const nextMode = pick([0o600, 0o644, 0o755]);
            storage.chmodWorkspacePath("/workspace/" + rel, nextMode);
            const cur = model[rel];
            if (cur.kind === "file") {
              model[rel] = { ...cur, mode: nextMode };
            }
          }
        } else if (r < 0.70) {
          // Symlink
          currentOp = "symlink";
          const rel = pick(SYMLINK_POOL);
          const target = pick(["../a.txt", "../bin/tool", "../nonexistent"]);
          storage.mkdirpWorkspace("/workspace/links", 0o755);
          delete model["links"];
          storage.writeWorkspaceLink("/workspace/" + rel, target);
          model[rel] = { kind: "symlink", target };
        } else if (r < 0.76) {
          // Empty dir
          currentOp = "mkdir";
          const dir = pick(EMPTY_DIR_POOL);
          const mode = pick([0o700, 0o755]);
          if (!Object.keys(model).some((k) => k === dir || k.startsWith(dir + "/"))) {
            storage.mkdirpWorkspace("/workspace/" + dir, mode);
            model[dir] = { kind: "dir", mode };
          }
        } else if (r < 0.86) {
          // Fire unawaited flush or GC (deliberately overlapping with following operations!)
          currentOp = "unawaited_flush_or_gc";
          if (rand() < 0.8) {
            pendingAsync.push(storage.flushToIdb());
          } else {
            pendingAsync.push(storage.collectGarbage());
          }
        } else if (r < 0.93) {
          // Create snapshot (pinned & persisted atomically)
          currentOp = "snapshot";
          await drainPending();
          const capturedModel = cloneModel(model);
          const snap = await storage.createSnapshot(`s-${step}`);
          snapshotModels.set(snap.id, capturedModel);
          // Immediately overlap next flush without awaiting
          if (rand() < 0.5) {
            pendingAsync.push(storage.flushToIdb());
          }
        } else if (r < 0.97) {
          // Restore a random retained snapshot (with overlapping flush!)
          currentOp = "restore";
          await drainPending();
          const snaps = storage.getSnapshots();
          if (snaps.length > 0) {
            const targetSnap = pick(snaps);
            const expectedModel = snapshotModels.get(targetSnap.id);
            if (expectedModel) {
              const pRestore = storage.restoreSnapshot(targetSnap, { flushAfter: false });
              // Deliberately fire an unawaited flush right behind restore!
              const pFlush = storage.flushToIdb();
              await Promise.all([pRestore, pFlush]);
              model = cloneModel(expectedModel);
              const actual = await storage.captureWorkspaceEntries({ includeGit: false });
              expect(fingerprintEntries(actual)).toBe(fingerprintEntries(model));
            }
          }
        } else {
          // Reload cycle: drain pending ops, flush, reload fresh WorkspaceStorage, verify ALL invariants!
          currentOp = "reload";
          await drainPending();
          await storage.flushToIdb();
          storage.dispose();

          await _resetDbConnectionForTests();
          memFs = new MemoryFs();
          storage = new WorkspaceStorage({ memFs, debounceMs: 5000 });
          const hydrated = await storage.hydrate();
          expect(hydrated.error).toBeUndefined();
          expect(hydrated.missingBlobs).toEqual([]);

          // 1) Reloaded live workspace must equal model byte-for-byte
          const reloadedEntries = await storage.captureWorkspaceEntries({ includeGit: false });
          expect(fingerprintEntries(reloadedEntries)).toBe(fingerprintEntries(model));

          // 2) IDB blob count must NEVER exceed referenced hashes in ws_entries U snapshots (<=20)
          const idbBlobs = await readAllIdbBlobKeys();
          const idbRefs = await readAllIdbReferencedHashes();
          expect(idbBlobs.length).toBeLessThanOrEqual(idbRefs.size);

          // 3) RAM blobStore count must NEVER exceed referenced hashes in live U retained snapshots (<=30)
          const ramRefs = new Set<string>();
          const liveManifest = await storage.captureWorkspaceManifest({ includeGit: true });
          for (const e of Object.values(liveManifest)) {
            if (e.kind === "file") ramRefs.add(e.hash);
          }
          for (const s of storage.getSnapshots()) {
            if (!s.manifest) continue;
            for (const e of Object.values(s.manifest)) {
              if (e.kind === "file") ramRefs.add(e.hash);
            }
          }
          expect(storage.getBlobStoreStats().blobCount).toBeLessThanOrEqual(ramRefs.size);
          expect(storage.getSnapshots().length).toBeLessThanOrEqual(MAX_PERSISTED_SNAPSHOTS);
        }
      }

      // Final drain, reload, and verify EVERY retained snapshot restores to its exact captured model!
      currentOp = "final_verify";
      await drainPending();
      await storage.flushToIdb();
      storage.dispose();

      await _resetDbConnectionForTests();
      memFs = new MemoryFs();
      storage = new WorkspaceStorage({ memFs, debounceMs: 5000 });
      await storage.hydrate();

      const finalLive = await storage.captureWorkspaceEntries({ includeGit: false });
      expect(fingerprintEntries(finalLive)).toBe(fingerprintEntries(model));

      const retainedAfterReload = storage.getSnapshots();
      expect(retainedAfterReload.length).toBeGreaterThan(0);
      for (const snap of retainedAfterReload) {
        const expected = snapshotModels.get(snap.id);
        expect(expected).toBeDefined();
        await storage.restoreSnapshot(snap);
        const restored = await storage.captureWorkspaceEntries({ includeGit: false });
        expect(fingerprintEntries(restored)).toBe(fingerprintEntries(expected!));
      }

      storage.dispose();
    } catch (err) {
      storage.dispose();
      const detail = `[randomized-model-test] FAILED with seed=0x${SEED.toString(16)} at step=${currentStep} op=${currentOp}`;
      if (err instanceof Error) {
        err.message = `${detail}\n${err.message}`;
      }
      throw err;
    }
  });
});
