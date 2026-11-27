import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { WorkspaceSnapshot } from "../../types";
import {
  MAX_IN_MEMORY_SNAPSHOTS,
  MAX_PERSISTED_SNAPSHOTS,
  SandboxKernel,
} from "../kernelManager";
import {
  _resetDbConnectionForTests,
  _setBlockedTimeoutForTests,
  BACKUP_KEY_SNAPSHOTS_V1,
  BACKUP_KEY_WORKSPACE_V1,
  DB_NAME,
  DB_VERSION,
  loadPersistedSnapshots,
  loadPersistedThreads,
  loadPersistedWorkspaceV2,
  onStorageWarning,
  STORE_BLOBS,
  STORE_KV,
  STORE_SNAPSHOTS,
  STORE_WS_ENTRIES,
  type StorageWarningEvent,
} from "../persistence";

const enc = new TextEncoder();

async function openRawDb(version: number, onUpgrade?: (db: IDBDatabase) => void): Promise<IDBDatabase> {
  return await new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, version);
    req.onupgradeneeded = () => {
      onUpgrade?.(req.result);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function rawPut(db: IDBDatabase, store: string, key: string, value: unknown): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(store, "readwrite");
    tx.objectStore(store).put(value, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function rawGet<T>(db: IDBDatabase, store: string, key: string): Promise<T | undefined> {
  return await new Promise<T | undefined>((resolve, reject) => {
    const tx = db.transaction(store, "readonly");
    const req = tx.objectStore(store).get(key);
    req.onsuccess = () => resolve(req.result as T | undefined);
    req.onerror = () => reject(req.error);
  });
}

async function rawKeys(db: IDBDatabase, store: string): Promise<string[]> {
  return await new Promise<string[]>((resolve, reject) => {
    const tx = db.transaction(store, "readonly");
    const req = tx.objectStore(store).getAllKeys();
    req.onsuccess = () => resolve(req.result as string[]);
    req.onerror = () => reject(req.error);
  });
}

async function rawDelete(db: IDBDatabase, store: string, key: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(store, "readwrite");
    tx.objectStore(store).delete(key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

describe("IndexedDB v1 -> v3 migration, fault safety, missing blobs, blocked upgrade, and blob GC", () => {
  beforeEach(async () => {
    await _resetDbConnectionForTests();
    _setBlockedTimeoutForTests(null);
    // Fresh isolated IndexedDB instance per test
    (globalThis as unknown as { indexedDB: IDBFactory }).indexedDB = new IDBFactory();
  });

  afterEach(async () => {
    await _resetDbConnectionForTests();
    _setBlockedTimeoutForTests(null);
  });

  it("migrates original workspace:v1 + threads:v1 cleanly and preserves exact bytes & modes", async () => {
    const binBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0xfe, 0xff]);
    const scriptBytes = enc.encode("#!/bin/sh\necho hi\n");

    // Seed a real v1 database with ONLY the `kv` store
    const v1db = await openRawDb(1, (db) => {
      db.createObjectStore(STORE_KV);
    });
    await rawPut(v1db, STORE_KV, "workspace:v1", {
      files: {
        "assets/icon.png": { bytes: binBytes, mode: 0o600 },
        "bin/deploy": { bytes: scriptBytes, mode: 0o755 },
      },
      baseline: { "bin/deploy": "#!/bin/sh\necho old\n" },
      repoName: "eddie-repo",
      savedAt: 1700001234000,
    });
    await rawPut(v1db, STORE_KV, "threads:v1", [
      { id: "thr_existing", title: "Eddie thread", driver: "claude-cli", model: "default", status: "idle", createdAt: 1, updatedAt: 1, messages: [], nativeHistory: [] },
    ]);
    v1db.close();

    const kernel = new SandboxKernel();
    const res = await kernel.hydrateFromPersistence();
    expect(res.error).toBeUndefined();
    expect(res.restored).toBe(true);
    expect(res.repoName).toBe("eddie-repo");
    expect(res.missingBlobs).toEqual([]);

    const entries = await kernel.captureWorkspaceEntries({ includeGit: true });
    const icon = entries["assets/icon.png"];
    expect(icon.kind === "file" && Array.from(icon.bytes)).toEqual(Array.from(binBytes));
    expect(icon.kind === "file" && icon.mode).toBe(0o600);
    const deploy = entries["bin/deploy"];
    expect(deploy.kind === "file" && deploy.mode).toBe(0o755);

    // Verify threads:v1 untouched and workspace:v1 deleted after atomic commit
    const threads = await loadPersistedThreads();
    expect(threads?.map((t) => t.id)).toEqual(["thr_existing"]);

    await _resetDbConnectionForTests();
    const v3db = await openRawDb(DB_VERSION);
    expect(await rawGet(v3db, STORE_KV, "workspace:v1")).toBeUndefined();
    const v1Backup = await rawGet<{ repoName: string; files: Record<string, unknown> }>(
      v3db,
      STORE_KV,
      BACKUP_KEY_WORKSPACE_V1
    );
    expect(v1Backup?.repoName).toBe("eddie-repo");
    expect(v1Backup?.files["assets/icon.png"]).toBeDefined();
    expect(await rawGet(v3db, STORE_KV, "workspace:meta:v2")).toBeDefined();
    expect((await rawKeys(v3db, STORE_WS_ENTRIES)).sort()).toEqual(["assets/icon.png", "bin/deploy"]);
    const blobKeys = await rawKeys(v3db, STORE_BLOBS);
    expect(blobKeys.every((k) => k.startsWith("sha256:"))).toBe(true);
    v3db.close();
  });

  it("migrates legacy snapshots:v1 with string maps AND round-one { bytes, mode } entries into per-snapshot records", async () => {
    const binBytes = new Uint8Array([0x00, 0xde, 0xad, 0xbe, 0xef]);

    const v1db = await openRawDb(1, (db) => {
      db.createObjectStore(STORE_KV);
    });
    const legacySnaps: WorkspaceSnapshot[] = [
      {
        id: "snap_str_v1",
        label: "Old string snapshot",
        createdAt: 1000,
        files: {
          "README.md": "# Legacy\n",
          "scripts/run.sh": "#!/bin/sh\necho ok\n",
        },
      },
      {
        id: "snap_bin_r1",
        label: "Round-1 binary snapshot",
        createdAt: 2000,
        files: {
          "data/raw.bin": { kind: "file", bytes: binBytes, mode: 0o600 },
          "bin/tool": { kind: "file", bytes: enc.encode("exec"), mode: 0o755 },
          "node_modules/.bin/tool": { kind: "symlink", target: "../../bin/tool" },
          "empty/dir": { kind: "dir", mode: 0o700 },
        },
      },
    ];
    await rawPut(v1db, STORE_KV, "snapshots:v1", legacySnaps);
    v1db.close();

    const snapRes = await loadPersistedSnapshots();
    expect(snapRes.error).toBeUndefined();
    expect(snapRes.snapshots).toHaveLength(2);
    expect(snapRes.snapshots![0].id).toBe("snap_str_v1");
    expect(snapRes.snapshots![1].id).toBe("snap_bin_r1");
    expect(snapRes.snapshots![0].manifest?.["scripts/run.sh"]).toMatchObject({ kind: "file", mode: 0o755 });
    expect(snapRes.snapshots![1].manifest?.["data/raw.bin"]).toMatchObject({ kind: "file", mode: 0o600 });
    expect(snapRes.snapshots![1].manifest?.["node_modules/.bin/tool"]).toEqual({
      kind: "symlink",
      target: "../../bin/tool",
    });
    expect(snapRes.snapshots![1].manifest?.["empty/dir"]).toEqual({ kind: "dir", mode: 0o700 });

    // Confirm snapshots:v1 was moved to snapshots:v1:backup and each snapshot is stored individually
    await _resetDbConnectionForTests();
    const v3db = await openRawDb(DB_VERSION);
    expect(await rawGet(v3db, STORE_KV, "snapshots:v1")).toBeUndefined();
    const snapBackup = await rawGet<WorkspaceSnapshot[]>(v3db, STORE_KV, BACKUP_KEY_SNAPSHOTS_V1);
    expect(snapBackup).toHaveLength(2);
    expect((await rawKeys(v3db, STORE_SNAPSHOTS)).sort()).toEqual(["snap_bin_r1", "snap_str_v1"]);
    v3db.close();

    // Verify a fresh kernel can hydrate & rewind to the migrated binary snapshot
    const kernel = new SandboxKernel();
    const resolved = await kernel.resolveSnapshotEntriesAsync(snapRes.snapshots![1]);
    const raw = resolved["data/raw.bin"];
    expect(raw.kind === "file" && Array.from(raw.bytes)).toEqual(Array.from(binBytes));
    expect(raw.kind === "file" && raw.mode).toBe(0o600);
  });

  it("preserves workspace:v1 untouched and locks persistence when migration fails", async () => {
    const warnings: StorageWarningEvent[] = [];
    const unsub = onStorageWarning((e) => warnings.push(e));

    // Seed workspace:v1 with a corrupt entry that causes migration to throw
    const v1db = await openRawDb(1, (db) => {
      db.createObjectStore(STORE_KV);
    });
    await rawPut(v1db, STORE_KV, "workspace:v1", {
      files: {
        "important.txt": { bytes: enc.encode("Eddie's real work"), mode: 0o644 },
        "corrupt.bin": { bytes: null, mode: 0o644 },
      },
      baseline: {},
      repoName: "real-project",
      savedAt: 1700000000000,
    });
    v1db.close();

    const kernel = new SandboxKernel();
    const res = await kernel.hydrateFromPersistence();
    expect(res.restored).toBe(false);
    expect(res.error?.kind).toBe("migration_failed");
    expect(kernel.isPersistenceLocked()).toBe(true);
    expect(warnings.some((w) => w.kind === "migration_failed")).toBe(true);

    // Even if flushWorkspaceToIdb() is called, persistence is locked so starter files CANNOT overwrite v1
    const flushRes = await kernel.flushWorkspaceToIdb();
    expect(flushRes).toBeNull();

    await _resetDbConnectionForTests();
    const checkDb = await openRawDb(DB_VERSION);
    expect(await rawGet(checkDb, STORE_KV, "workspace:meta:v2")).toBeUndefined();
    const preservedV1 = await rawGet<{ files: Record<string, unknown> }>(checkDb, STORE_KV, "workspace:v1");
    expect(preservedV1).toBeDefined();
    expect(preservedV1?.files["important.txt"]).toBeDefined();

    // Once the corrupt entry is repaired, v1 is still authoritative and migrates cleanly!
    await rawPut(checkDb, STORE_KV, "workspace:v1", {
      files: {
        "important.txt": { bytes: enc.encode("Eddie's real work"), mode: 0o644 },
      },
      baseline: {},
      repoName: "real-project",
      savedAt: 1700000000000,
    });
    checkDb.close();

    const kernel2 = new SandboxKernel();
    const res2 = await kernel2.hydrateFromPersistence();
    expect(res2.error).toBeUndefined();
    expect(res2.restored).toBe(true);
    expect(kernel2.readWorkspaceFile("/workspace/important.txt")).toBe("Eddie's real work");

    unsub();
  });

  it("surfaces missing blobs instead of silently dropping files on load", async () => {
    const warnings: StorageWarningEvent[] = [];
    const unsub = onStorageWarning((e) => warnings.push(e));

    const kernel1 = new SandboxKernel();
    await kernel1.restoreWorkspaceEntries(
      {
        "keep.txt": { kind: "file", bytes: enc.encode("still here"), mode: 0o644 },
        "lost.bin": { kind: "file", bytes: new Uint8Array([1, 2, 3, 4, 0, 5]), mode: 0o644 },
      },
      { preserveGit: true, clearFirst: true }
    );
    await kernel1.flushWorkspaceToIdb();
    const manifest = await kernel1.captureWorkspaceManifest({ includeGit: true });
    const lostEntry = manifest["lost.bin"];
    expect(lostEntry.kind).toBe("file");

    // Delete lost.bin's blob directly from IndexedDB to simulate corruption
    await _resetDbConnectionForTests();
    const db = await openRawDb(DB_VERSION);
    if (lostEntry.kind === "file") {
      await rawDelete(db, STORE_BLOBS, lostEntry.hash);
    }
    db.close();

    const kernel2 = new SandboxKernel();
    const hydrated = await kernel2.hydrateFromPersistence();
    expect(hydrated.restored).toBe(true);
    expect(hydrated.missingBlobs).toHaveLength(1);
    expect(hydrated.missingBlobs[0].path).toBe("lost.bin");
    expect(warnings.some((w) => w.kind === "missing_blobs" && w.missingPaths?.includes("lost.bin"))).toBe(
      true
    );
    expect(kernel2.readWorkspaceFile("/workspace/keep.txt")).toBe("still here");

    unsub();
  });

  it("handles onblocked upgrades and closes connections cleanly on versionchange", async () => {
    const warnings: StorageWarningEvent[] = [];
    const unsub = onStorageWarning((e) => warnings.push(e));
    _setBlockedTimeoutForTests(80);

    // Hold open a v1 connection that ignores versionchange (simulating an old tab)
    const blockerDb = await openRawDb(1, (db) => {
      db.createObjectStore(STORE_KV);
    });

    const blockedRes = await loadPersistedWorkspaceV2();
    expect(blockedRes.error?.kind).toBe("blocked");
    expect(warnings.some((w) => w.kind === "blocked")).toBe(true);

    // Release the blocker and open v3 cleanly
    blockerDb.close();
    const okRes = await loadPersistedWorkspaceV2();
    expect(okRes.error).toBeUndefined();

    // Now verify our live v3 connection reacts to a future versionchange by closing cleanly
    const v4Promise = openRawDb(DB_VERSION + 1);
    const v4db = await v4Promise;
    expect(v4db.version).toBe(DB_VERSION + 1);
    expect(warnings.some((w) => w.kind === "versionchange")).toBe(true);
    v4db.close();

    unsub();
  });

  it("garbage-collects unreferenced blobs in both RAM and IDB and writes only 1 snapshot per turn", async () => {
    const kernel = new SandboxKernel();
    await kernel.hydrateFromPersistence();

    // 1) Rewrite a 64 KiB binary file 50 times with flushes and NO snapshots -> only 2 blobs retained!
    const payload = new Uint8Array(64 * 1024);
    for (let i = 0; i < 50; i++) {
      payload[0] = i & 0xff;
      payload[1] = (i >> 8) & 0xff;
      payload[2] = 0; // binary
      await kernel.restoreWorkspaceEntries(
        {
          "db/state.sqlite": { kind: "file", bytes: payload, mode: 0o644 },
          "static.txt": { kind: "file", bytes: enc.encode("unchanged"), mode: 0o644 },
        },
        { preserveGit: true, clearFirst: true }
      );
      await kernel.flushWorkspaceToIdb();
    }

    await _resetDbConnectionForTests();
    const db1 = await openRawDb(DB_VERSION);
    const blobsAfter50Rewrites = await rawKeys(db1, STORE_BLOBS);
    db1.close();
    // Only live db/state.sqlite + static.txt = 2 blobs (NOT 51!)
    expect(blobsAfter50Rewrites.length).toBe(2);
    expect(kernel.getBlobStoreStats().blobCount).toBe(2);

    // 2) Now create 35 snapshots (exceeding both MAX_PERSISTED_SNAPSHOTS=20 and MAX_IN_MEMORY_SNAPSHOTS=30)
    // WorkspaceStorage owns the snapshot list and pins + persists 1 record per turn atomically!
    const created: WorkspaceSnapshot[] = [];
    for (let i = 1; i <= 35; i++) {
      payload[0] = i;
      payload[3] = 0xaa;
      await kernel.restoreWorkspaceEntries(
        {
          "db/state.sqlite": { kind: "file", bytes: payload, mode: 0o644 },
          "static.txt": { kind: "file", bytes: enc.encode("unchanged"), mode: 0o644 },
        },
        { preserveGit: true, clearFirst: true }
      );
      await kernel.flushWorkspaceToIdb();
      const snap = await kernel.createWorkspaceSnapshot(`Turn ${i}`);
      created.push(snap);
      expect(kernel.getLastSnapshotWriteStats()?.snapshotsPut).toBe(1);
    }

    await _resetDbConnectionForTests();
    const db2 = await openRawDb(DB_VERSION);
    const idbSnapKeys = await rawKeys(db2, STORE_SNAPSHOTS);
    const idbBlobKeys = await rawKeys(db2, STORE_BLOBS);
    db2.close();

    // IDB keeps at most 20 snapshots and their blobs + static.txt = 21 blobs
    expect(idbSnapKeys.length).toBe(MAX_PERSISTED_SNAPSHOTS);
    expect(idbBlobKeys.length).toBeLessThanOrEqual(MAX_PERSISTED_SNAPSHOTS + 1);

    // RAM keeps at most 30 retained snapshots' blobs + static.txt = 31 blobs (evicted snapshots 1..5 are freed!)
    expect(kernel.getSnapshots()).toHaveLength(MAX_IN_MEMORY_SNAPSHOTS);
    expect(kernel.getBlobStoreStats().blobCount).toBeLessThanOrEqual(MAX_IN_MEMORY_SNAPSHOTS + 1);

    // Snapshot #6 (index 5 overall -> oldest of the 30 retained in RAM, evicted from IDB's 20) still resolves from RAM!
    const oldestInMemorySnap = created[created.length - MAX_IN_MEMORY_SNAPSHOTS];
    const resolvedFromRam = await kernel.resolveSnapshotEntriesAsync(oldestInMemorySnap);
    const ramFile = resolvedFromRam["db/state.sqlite"];
    expect(ramFile.kind === "file" && ramFile.bytes[0]).toBe(6);
  });
});
