import type { LlmConversationMessage } from "../agent/llmClient";
import type { ThreadRecord } from "../controlPlane/contracts";
import type {
  ChatMessage,
  WorkspaceEntry,
  WorkspaceManifestEntry,
  WorkspaceSnapshot,
} from "../types";
import { hashBytes, normalizeSnapshotEntry } from "./workspaceArchive";

export const DB_NAME = "browser-claude-code-db";
export const DB_VERSION = 3;
export const STORE_KV = "kv";
export const STORE_BLOBS = "blobs";
export const STORE_WS_ENTRIES = "ws_entries";
export const STORE_SNAPSHOTS = "snapshots";
export const BACKUP_KEY_WORKSPACE_V1 = "workspace:v1:backup";
export const BACKUP_KEY_SNAPSHOTS_V1 = "snapshots:v1:backup";

export interface PersistedFileEntry {
  bytes: Uint8Array;
  mode: number;
}

/** Legacy v1 single-blob workspace record (migrated atomically on load) */
export interface PersistedWorkspaceRecord {
  files: Record<string, PersistedFileEntry>;
  baseline: Record<string, string>;
  repoName: string | null;
  savedAt: number;
}

export interface PersistedWorkspaceMetaV2 {
  version: 2;
  baseline: Record<string, string>;
  repoName: string | null;
  savedAt: number;
}

export interface LoadedWorkspaceV2 {
  manifest: Record<string, WorkspaceManifestEntry>;
  blobs: Map<string, Uint8Array>;
  baseline: Record<string, string>;
  repoName: string | null;
  savedAt: number;
}

export interface StorageErrorInfo {
  kind: "blocked" | "migration_failed" | "read_failed";
  message: string;
}

export interface LoadWorkspaceResult {
  workspace: LoadedWorkspaceV2 | null;
  missingBlobs: Array<{ path: string; hash: string }>;
  error?: StorageErrorInfo;
}

export interface LoadSnapshotsResult {
  snapshots: WorkspaceSnapshot[] | null;
  error?: StorageErrorInfo;
}

export interface PersistenceWriteStats {
  blobsWritten: number;
  bytesWritten: number;
  blobsDeleted: number;
  entriesPut: number;
  entriesDeleted: number;
}

export interface SnapshotWriteStats {
  blobsWritten: number;
  bytesWritten: number;
  blobsDeleted: number;
  snapshotsPut: number;
  snapshotsDeleted: number;
  manifestBytes: number;
}

export interface StorageWarningEvent {
  kind: "blocked" | "versionchange" | "missing_blobs" | "migration_failed";
  message: string;
  missingPaths?: string[];
}

export interface PersistedConversationRecord {
  messages: ChatMessage[];
  history: LlmConversationMessage[];
  savedAt: number;
}

export class StorageBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StorageBlockedError";
  }
}

const warningListeners = new Set<(event: StorageWarningEvent) => void>();

export function onStorageWarning(fn: (event: StorageWarningEvent) => void): () => void {
  warningListeners.add(fn);
  return () => warningListeners.delete(fn);
}

function emitStorageWarning(event: StorageWarningEvent): void {
  for (const fn of warningListeners) {
    try {
      fn(event);
    } catch {
      // never break storage paths from a listener
    }
  }
}

let dbPromise: Promise<IDBDatabase> | null = null;
let blockedTimeoutOverrideMs: number | null = null;

/** Test helper to override how long `openDb` waits on `onblocked` before rejecting. */
export function _setBlockedTimeoutForTests(ms: number | null): void {
  blockedTimeoutOverrideMs = ms;
}

function openDb(): Promise<IDBDatabase> {
  if (typeof indexedDB === "undefined") {
    return Promise.reject(new Error("IndexedDB unavailable"));
  }
  if (!dbPromise) {
    dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
      let settled = false;
      let blockTimer: ReturnType<typeof setTimeout> | null = null;

      const clearBlockTimer = () => {
        if (blockTimer !== null) {
          globalThis.clearTimeout(blockTimer);
          blockTimer = null;
        }
      };

      const req = indexedDB.open(DB_NAME, DB_VERSION);

      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_KV)) {
          db.createObjectStore(STORE_KV);
        }
        if (!db.objectStoreNames.contains(STORE_BLOBS)) {
          db.createObjectStore(STORE_BLOBS);
        }
        if (!db.objectStoreNames.contains(STORE_WS_ENTRIES)) {
          db.createObjectStore(STORE_WS_ENTRIES);
        }
        if (!db.objectStoreNames.contains(STORE_SNAPSHOTS)) {
          db.createObjectStore(STORE_SNAPSHOTS);
        }
      };

      req.onblocked = () => {
        const msg =
          "IndexedDB upgrade is blocked by another open WASMCode tab. Close other tabs on this origin and reload.";
        emitStorageWarning({ kind: "blocked", message: msg });
        if (blockTimer === null && !settled) {
          const timeoutMs = blockedTimeoutOverrideMs ?? 4000;
          blockTimer = globalThis.setTimeout(() => {
            if (settled) return;
            settled = true;
            dbPromise = null;
            reject(new StorageBlockedError(msg));
          }, timeoutMs);
        }
      };

      req.onsuccess = () => {
        clearBlockTimer();
        const db = req.result;
        if (settled) {
          db.close();
          return;
        }
        settled = true;
        db.onversionchange = () => {
          db.close();
          dbPromise = null;
          emitStorageWarning({
            kind: "versionchange",
            message: "Storage was upgraded in another tab. Reload this tab to reconnect.",
          });
        };
        resolve(db);
      };

      req.onerror = () => {
        clearBlockTimer();
        if (settled) return;
        settled = true;
        dbPromise = null;
        reject(req.error ?? new Error("Failed to open IndexedDB"));
      };
    });
  }
  return dbPromise;
}

/** Test helper to close/reset cached DB connection when testing against fake-indexeddb */
export async function _resetDbConnectionForTests(): Promise<void> {
  const pending = dbPromise;
  dbPromise = null;
  if (pending) {
    try {
      const db = await pending;
      db.close();
    } catch {
      // ignore rejected pending open
    }
  }
}

async function kvGetStrict<T>(db: IDBDatabase, key: string): Promise<T | null> {
  return await new Promise<T | null>((resolve, reject) => {
    const tx = db.transaction(STORE_KV, "readonly");
    const req = tx.objectStore(STORE_KV).get(key);
    req.onsuccess = () => resolve((req.result as T | undefined) ?? null);
    req.onerror = () => reject(req.error ?? new Error(`Failed reading kv/${key}`));
    tx.onabort = () => reject(tx.error ?? new Error(`Aborted reading kv/${key}`));
  });
}

async function kvGet<T>(key: string): Promise<T | null> {
  try {
    const db = await openDb();
    return await kvGetStrict<T>(db, key);
  } catch {
    return null;
  }
}

async function kvSet<T>(key: string, value: T): Promise<void> {
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_KV, "readwrite");
    tx.objectStore(STORE_KV).put(value, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("IndexedDB write failed"));
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted"));
  });
}

async function kvDelete(key: string): Promise<void> {
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_KV, "readwrite");
      tx.objectStore(STORE_KV).delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // ignore cleanup failures
  }
}

async function hashBatch<T>(
  items: T[],
  fn: (item: T) => Promise<void>,
  concurrency = 128
): Promise<void> {
  for (let i = 0; i < items.length; i += concurrency) {
    const slice = items.slice(i, i + concurrency);
    await Promise.all(slice.map(fn));
  }
}

/**
 * Pure diff helper for incremental per-file IndexedDB persistence:
 * returns ONLY entries whose manifest changed, deleted paths, and blobs not yet persisted.
 */
export function computeWorkspacePersistenceDelta(
  prevManifest: Record<string, WorkspaceManifestEntry>,
  nextManifest: Record<string, WorkspaceManifestEntry>,
  blobStore: Map<string, Uint8Array>,
  persistedBlobHashes: Set<string>
): {
  puts: Array<[string, WorkspaceManifestEntry]>;
  deletes: string[];
  newBlobs: Array<[string, Uint8Array]>;
  dereferencedHashes: string[];
} {
  const puts: Array<[string, WorkspaceManifestEntry]> = [];
  const deletes: string[] = [];
  const newBlobs: Array<[string, Uint8Array]> = [];
  const queuedBlobHashes = new Set<string>();
  const dereferencedSet = new Set<string>();

  for (const [relPath, nextEntry] of Object.entries(nextManifest)) {
    const prev = prevManifest[relPath];
    const unchanged =
      prev !== undefined &&
      prev.kind === nextEntry.kind &&
      (nextEntry.kind === "file"
        ? prev.kind === "file" &&
          prev.hash === nextEntry.hash &&
          prev.mode === nextEntry.mode &&
          prev.size === nextEntry.size
        : nextEntry.kind === "symlink"
        ? prev.kind === "symlink" && prev.target === nextEntry.target
        : prev.kind === "dir" && prev.mode === nextEntry.mode);

    if (!unchanged) {
      puts.push([relPath, nextEntry]);
      if (prev && prev.kind === "file" && (nextEntry.kind !== "file" || prev.hash !== nextEntry.hash)) {
        dereferencedSet.add(prev.hash);
      }
    }
    if (
      nextEntry.kind === "file" &&
      !persistedBlobHashes.has(nextEntry.hash) &&
      !queuedBlobHashes.has(nextEntry.hash)
    ) {
      const bytes = blobStore.get(nextEntry.hash);
      if (bytes) {
        newBlobs.push([nextEntry.hash, bytes]);
        queuedBlobHashes.add(nextEntry.hash);
      }
    }
  }

  for (const [relPath, prev] of Object.entries(prevManifest)) {
    if (!Object.prototype.hasOwnProperty.call(nextManifest, relPath)) {
      deletes.push(relPath);
      if (prev.kind === "file") {
        dereferencedSet.add(prev.hash);
      }
    }
  }

  return { puts, deletes, newBlobs, dereferencedHashes: Array.from(dereferencedSet) };
}

/**
 * Incrementally persist ONLY changed files, deleted paths, unseen content blobs, and
 * optionally delete newly-orphaned blobs in the same atomic transaction.
 */
export async function saveWorkspaceDelta(params: {
  puts: Array<[string, WorkspaceManifestEntry]>;
  deletes: string[];
  newBlobs: Array<[string, Uint8Array]>;
  deleteBlobHashes?: string[];
  baseline: Record<string, string>;
  repoName: string | null;
  savedAt: number;
}): Promise<PersistenceWriteStats> {
  const db = await openDb();
  let bytesWritten = 0;
  const deleteBlobs = params.deleteBlobHashes ?? [];

  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction([STORE_BLOBS, STORE_WS_ENTRIES, STORE_KV], "readwrite");
    const blobStore = tx.objectStore(STORE_BLOBS);
    const entryStore = tx.objectStore(STORE_WS_ENTRIES);
    const kvStore = tx.objectStore(STORE_KV);

    for (const [hash, bytes] of params.newBlobs) {
      blobStore.put(bytes, hash);
      bytesWritten += bytes.byteLength;
    }
    for (const hash of deleteBlobs) {
      blobStore.delete(hash);
    }
    for (const [relPath, entry] of params.puts) {
      entryStore.put(entry, relPath);
    }
    for (const relPath of params.deletes) {
      entryStore.delete(relPath);
    }

    const meta: PersistedWorkspaceMetaV2 = {
      version: 2,
      baseline: params.baseline,
      repoName: params.repoName,
      savedAt: params.savedAt,
    };
    kvStore.put(meta, "workspace:meta:v2");

    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("Incremental IndexedDB save failed"));
    tx.onabort = () => reject(tx.error ?? new Error("Incremental IndexedDB save aborted"));
  });

  return {
    blobsWritten: params.newBlobs.length,
    bytesWritten,
    blobsDeleted: deleteBlobs.length,
    entriesPut: params.puts.length,
    entriesDeleted: params.deletes.length,
  };
}

export async function loadBlobsByHashes(hashes: Iterable<string>): Promise<Map<string, Uint8Array>> {
  const out = new Map<string, Uint8Array>();
  const unique = Array.from(new Set(hashes));
  if (unique.length === 0) return out;
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_BLOBS, "readonly");
    const store = tx.objectStore(STORE_BLOBS);
    for (const hash of unique) {
      const req = store.get(hash);
      req.onsuccess = () => {
        const val = req.result as Uint8Array | ArrayBuffer | undefined;
        if (val) {
          out.set(hash, val instanceof Uint8Array ? val : new Uint8Array(val));
        }
      };
    }
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("Failed reading stored blobs"));
    tx.onabort = () => reject(tx.error ?? new Error("Aborted reading stored blobs"));
  });
  return out;
}

/**
 * Load persisted workspace (v2 per-entry + CAS blobs), migrating legacy `workspace:v1`
 * atomically in a single transaction. Never silently returns null on migration/read/block errors,
 * and explicitly reports any manifest entries whose content blob is missing.
 */
export async function loadPersistedWorkspaceV2(): Promise<LoadWorkspaceResult> {
  if (typeof indexedDB === "undefined") {
    return { workspace: null, missingBlobs: [] };
  }

  let db: IDBDatabase;
  try {
    db = await openDb();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const kind = err instanceof StorageBlockedError ? "blocked" : "read_failed";
    return { workspace: null, missingBlobs: [], error: { kind, message } };
  }

  try {
    const meta = await kvGetStrict<PersistedWorkspaceMetaV2>(db, "workspace:meta:v2");
    if (meta && meta.version === 2) {
      const manifest: Record<string, WorkspaceManifestEntry> = {};
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(STORE_WS_ENTRIES, "readonly");
        const store = tx.objectStore(STORE_WS_ENTRIES);
        const keysReq = store.getAllKeys();
        const valsReq = store.getAll();
        tx.oncomplete = () => {
          const keys = keysReq.result as string[];
          const vals = valsReq.result as WorkspaceManifestEntry[];
          for (let i = 0; i < keys.length; i++) {
            manifest[keys[i]] = vals[i];
          }
          resolve();
        };
        tx.onerror = () => reject(tx.error ?? new Error("Failed reading ws_entries"));
        tx.onabort = () => reject(tx.error ?? new Error("Aborted reading ws_entries"));
      });

      const hashes: string[] = [];
      for (const entry of Object.values(manifest)) {
        if (entry.kind === "file") hashes.push(entry.hash);
      }
      const blobs = await loadBlobsByHashes(hashes);

      const missingBlobs: Array<{ path: string; hash: string }> = [];
      for (const [relPath, entry] of Object.entries(manifest)) {
        if (entry.kind === "file" && !blobs.has(entry.hash)) {
          missingBlobs.push({ path: relPath, hash: entry.hash });
        }
      }
      if (missingBlobs.length > 0) {
        const sample = missingBlobs
          .slice(0, 3)
          .map((m) => m.path)
          .join(", ");
        const more = missingBlobs.length > 3 ? ` (+${missingBlobs.length - 3} more)` : "";
        emitStorageWarning({
          kind: "missing_blobs",
          message: `Storage warning: ${missingBlobs.length} file(s) missing content blobs (${sample}${more}).`,
          missingPaths: missingBlobs.map((m) => m.path),
        });
      }

      return {
        workspace: {
          manifest,
          blobs,
          baseline: meta.baseline ?? {},
          repoName: meta.repoName ?? null,
          savedAt: meta.savedAt ?? Date.now(),
        },
        missingBlobs,
      };
    }

    // One-time atomic migration from legacy `workspace:v1`
    const legacy = await kvGetStrict<PersistedWorkspaceRecord>(db, "workspace:v1");
    if (!legacy || !legacy.files || Object.keys(legacy.files).length === 0) {
      return { workspace: null, missingBlobs: [] };
    }

    try {
      const manifest: Record<string, WorkspaceManifestEntry> = {};
      const blobs = new Map<string, Uint8Array>();
      const puts: Array<[string, WorkspaceManifestEntry]> = [];
      const newBlobs: Array<[string, Uint8Array]> = [];

      const entries = Object.entries(legacy.files);
      await hashBatch(entries, async ([relPath, entry]) => {
        if (!entry || entry.bytes == null) {
          throw new Error(`Corrupt v1 entry for "${relPath}" (missing bytes)`);
        }
        const bytes = entry.bytes instanceof Uint8Array ? entry.bytes : new Uint8Array(entry.bytes);
        const hash = await hashBytes(bytes);
        const mode = (entry.mode || 0o644) & 0o7777;
        const mEntry: WorkspaceManifestEntry = { kind: "file", hash, size: bytes.byteLength, mode };
        manifest[relPath] = mEntry;
        puts.push([relPath, mEntry]);
        if (!blobs.has(hash)) {
          blobs.set(hash, bytes);
          newBlobs.push([hash, bytes]);
        }
      });

      const metaV2: PersistedWorkspaceMetaV2 = {
        version: 2,
        baseline: legacy.baseline ?? {},
        repoName: legacy.repoName ?? null,
        savedAt: legacy.savedAt ?? Date.now(),
      };

      // Atomic commit: write blobs + ws_entries + workspace:meta:v2, and rename workspace:v1
      // to BACKUP_KEY_WORKSPACE_V1 ("workspace:v1:backup") instead of deleting it so legacy data
      // stays recoverable. If anything fails, IDB aborts so workspace:v1 remains authoritative.
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction([STORE_BLOBS, STORE_WS_ENTRIES, STORE_KV], "readwrite");
        const blobStore = tx.objectStore(STORE_BLOBS);
        const entryStore = tx.objectStore(STORE_WS_ENTRIES);
        const kvStore = tx.objectStore(STORE_KV);

        for (const [hash, bytes] of newBlobs) {
          blobStore.put(bytes, hash);
        }
        for (const [relPath, mEntry] of puts) {
          entryStore.put(mEntry, relPath);
        }
        kvStore.put(metaV2, "workspace:meta:v2");
        kvStore.put(legacy, BACKUP_KEY_WORKSPACE_V1);
        kvStore.delete("workspace:v1");

        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new Error("v1->v2 workspace migration write failed"));
        tx.onabort = () => reject(tx.error ?? new Error("v1->v2 workspace migration aborted"));
      });

      return {
        workspace: {
          manifest,
          blobs,
          baseline: metaV2.baseline,
          repoName: metaV2.repoName,
          savedAt: metaV2.savedAt,
        },
        missingBlobs: [],
      };
    } catch (err) {
      const message = `Workspace migration from v1 failed (existing v1 data preserved): ${
        err instanceof Error ? err.message : String(err)
      }`;
      emitStorageWarning({ kind: "migration_failed", message });
      return {
        workspace: null,
        missingBlobs: [],
        error: { kind: "migration_failed", message },
      };
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      workspace: null,
      missingBlobs: [],
      error: { kind: "read_failed", message },
    };
  }
}

export async function clearPersistedWorkspace(): Promise<void> {
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction([STORE_WS_ENTRIES, STORE_BLOBS, STORE_KV, STORE_SNAPSHOTS], "readwrite");
      tx.objectStore(STORE_WS_ENTRIES).clear();
      tx.objectStore(STORE_BLOBS).clear();
      tx.objectStore(STORE_SNAPSHOTS).clear();
      tx.objectStore(STORE_KV).delete("workspace:meta:v2");
      tx.objectStore(STORE_KV).delete("workspace:v1");
      tx.objectStore(STORE_KV).delete("snapshots:v2");
      tx.objectStore(STORE_KV).delete("snapshots:v1");
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // ignore cleanup failures
  }
}

/**
 * Load persisted per-snapshot records from `STORE_SNAPSHOTS`.
 * Automatically migrates `snapshots:v2` (array) or legacy `snapshots:v1` (string maps or
 * `{ bytes, mode }` entries) atomically in a single transaction, preserving legacy data on error.
 */
export async function loadPersistedSnapshots(): Promise<LoadSnapshotsResult> {
  if (typeof indexedDB === "undefined") {
    return { snapshots: null };
  }

  let db: IDBDatabase;
  try {
    db = await openDb();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const kind = err instanceof StorageBlockedError ? "blocked" : "read_failed";
    return { snapshots: null, error: { kind, message } };
  }

  try {
    // 1) Primary per-record `snapshots` store (v3)
    const existing = await new Promise<WorkspaceSnapshot[]>((resolve, reject) => {
      const tx = db.transaction(STORE_SNAPSHOTS, "readonly");
      const req = tx.objectStore(STORE_SNAPSHOTS).getAll();
      req.onsuccess = () => resolve((req.result as WorkspaceSnapshot[]) ?? []);
      req.onerror = () => reject(req.error ?? new Error("Failed reading snapshots store"));
      tx.onabort = () => reject(tx.error ?? new Error("Aborted reading snapshots store"));
    });

    if (existing.length > 0) {
      existing.sort((a, b) => a.createdAt - b.createdAt);
      return { snapshots: existing };
    }

    // 2) One-time migration from `snapshots:v2` array in `kv`
    const v2Array = await kvGetStrict<WorkspaceSnapshot[]>(db, "snapshots:v2");
    if (v2Array && Array.isArray(v2Array) && v2Array.length > 0) {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction([STORE_SNAPSHOTS, STORE_KV], "readwrite");
        const snapStore = tx.objectStore(STORE_SNAPSHOTS);
        for (const snap of v2Array) {
          snapStore.put(snap, snap.id);
        }
        tx.objectStore(STORE_KV).delete("snapshots:v2");
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new Error("snapshots:v2 migration failed"));
        tx.onabort = () => reject(tx.error ?? new Error("snapshots:v2 migration aborted"));
      });
      const sorted = [...v2Array].sort((a, b) => a.createdAt - b.createdAt);
      return { snapshots: sorted };
    }

    // 3) One-time atomic migration from legacy `snapshots:v1` (string maps or `{ bytes, mode }`)
    const legacy = await kvGetStrict<WorkspaceSnapshot[]>(db, "snapshots:v1");
    if (!legacy || !Array.isArray(legacy) || legacy.length === 0) {
      return { snapshots: null };
    }

    try {
      const migrated: WorkspaceSnapshot[] = [];
      const newBlobs = new Map<string, Uint8Array>();

      for (const snap of legacy) {
        if (snap.manifest) {
          migrated.push({
            id: snap.id,
            label: snap.label,
            createdAt: snap.createdAt,
            manifest: snap.manifest,
          });
          continue;
        }
        const manifest: Record<string, WorkspaceManifestEntry> = {};
        const fileEntries = Object.entries(snap.files ?? {});
        await hashBatch(fileEntries, async ([relPath, rawEntry]) => {
          const clean = relPath.replace(/^\/+/, "").replace(/\/+$/, "");
          if (!clean || clean === ".git" || clean.startsWith(".git/")) return;
          const norm: WorkspaceEntry = normalizeSnapshotEntry(clean, rawEntry);
          if (norm.kind === "symlink") {
            manifest[clean] = { kind: "symlink", target: norm.target };
          } else if (norm.kind === "dir") {
            manifest[clean] = { kind: "dir", mode: norm.mode };
          } else {
            const hash = await hashBytes(norm.bytes);
            if (!newBlobs.has(hash)) newBlobs.set(hash, norm.bytes);
            manifest[clean] = { kind: "file", hash, size: norm.bytes.byteLength, mode: norm.mode };
          }
        });
        migrated.push({
          id: snap.id,
          label: snap.label,
          createdAt: snap.createdAt,
          manifest,
        });
      }

      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction([STORE_BLOBS, STORE_SNAPSHOTS, STORE_KV], "readwrite");
        const blobStore = tx.objectStore(STORE_BLOBS);
        const snapStore = tx.objectStore(STORE_SNAPSHOTS);
        for (const [hash, bytes] of newBlobs.entries()) {
          blobStore.put(bytes, hash);
        }
        for (const snap of migrated) {
          snapStore.put(snap, snap.id);
        }
        tx.objectStore(STORE_KV).put(legacy, BACKUP_KEY_SNAPSHOTS_V1);
        tx.objectStore(STORE_KV).delete("snapshots:v1");
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new Error("snapshots:v1 migration failed"));
        tx.onabort = () => reject(tx.error ?? new Error("snapshots:v1 migration aborted"));
      });

      migrated.sort((a, b) => a.createdAt - b.createdAt);
      return { snapshots: migrated };
    } catch (err) {
      const message = `Snapshot migration from v1 failed (existing v1 snapshots preserved): ${
        err instanceof Error ? err.message : String(err)
      }`;
      emitStorageWarning({ kind: "migration_failed", message });
      return { snapshots: null, error: { kind: "migration_failed", message } };
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { snapshots: null, error: { kind: "read_failed", message } };
  }
}

/**
 * Persist ONLY newly created/changed snapshots (1 record per snapshot), delete evicted snapshot IDs,
 * write unseen blobs, and delete newly-orphaned blobs in a single atomic transaction.
 */
export async function saveSnapshotDelta(params: {
  putSnapshots: WorkspaceSnapshot[];
  deleteSnapshotIds: string[];
  newBlobs: Array<[string, Uint8Array]>;
  deleteBlobHashes?: string[];
}): Promise<SnapshotWriteStats> {
  const sanitizedPuts = params.putSnapshots.map((s) => ({
    id: s.id,
    label: s.label,
    createdAt: s.createdAt,
    ...(s.manifest ? { manifest: s.manifest } : s.files ? { files: s.files } : {}),
  }));
  const deleteBlobs = params.deleteBlobHashes ?? [];
  let bytesWritten = 0;
  let manifestBytes = 0;
  for (const s of sanitizedPuts) {
    manifestBytes += new TextEncoder().encode(JSON.stringify(s)).byteLength;
  }

  if (typeof indexedDB !== "undefined") {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction([STORE_BLOBS, STORE_SNAPSHOTS], "readwrite");
      const blobStore = tx.objectStore(STORE_BLOBS);
      const snapStore = tx.objectStore(STORE_SNAPSHOTS);
      for (const [hash, bytes] of params.newBlobs) {
        blobStore.put(bytes, hash);
        bytesWritten += bytes.byteLength;
      }
      for (const hash of deleteBlobs) {
        blobStore.delete(hash);
      }
      for (const snap of sanitizedPuts) {
        snapStore.put(snap, snap.id);
      }
      for (const id of params.deleteSnapshotIds) {
        snapStore.delete(id);
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("Snapshot delta save failed"));
      tx.onabort = () => reject(tx.error ?? new Error("Snapshot delta save aborted"));
    });
  } else {
    for (const [, bytes] of params.newBlobs) {
      bytesWritten += bytes.byteLength;
    }
  }

  return {
    blobsWritten: params.newBlobs.length,
    bytesWritten,
    blobsDeleted: deleteBlobs.length,
    snapshotsPut: sanitizedPuts.length,
    snapshotsDeleted: params.deleteSnapshotIds.length,
    manifestBytes,
  };
}

/**
 * Authoritative single-transaction IndexedDB blob garbage collector:
 * scans `ws_entries` and `snapshots` in IDB and deletes every blob in `blobs`
 * not referenced by either store.
 */
export async function collectUnreferencedIdbBlobs(): Promise<{
  deletedHashes: string[];
  remainingBlobs: number;
}> {
  if (typeof indexedDB === "undefined") {
    return { deletedHashes: [], remainingBlobs: 0 };
  }
  const db = await openDb();
  const deletedHashes: string[] = [];
  let remainingBlobs = 0;

  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction([STORE_WS_ENTRIES, STORE_SNAPSHOTS, STORE_BLOBS], "readwrite");
    const wsStore = tx.objectStore(STORE_WS_ENTRIES);
    const snapStore = tx.objectStore(STORE_SNAPSHOTS);
    const blobStore = tx.objectStore(STORE_BLOBS);

    const wsReq = wsStore.getAll();
    const snapReq = snapStore.getAll();
    const blobKeysReq = blobStore.getAllKeys();

    let wsEntries: WorkspaceManifestEntry[] | null = null;
    let snaps: WorkspaceSnapshot[] | null = null;
    let blobKeys: string[] | null = null;

    const maybeSweep = () => {
      if (wsEntries === null || snaps === null || blobKeys === null) return;
      const referenced = new Set<string>();
      for (const entry of wsEntries) {
        if (entry && entry.kind === "file") referenced.add(entry.hash);
      }
      for (const snap of snaps) {
        if (!snap?.manifest) continue;
        for (const entry of Object.values(snap.manifest)) {
          if (entry && entry.kind === "file") referenced.add(entry.hash);
        }
      }
      for (const key of blobKeys) {
        if (!referenced.has(key)) {
          blobStore.delete(key);
          deletedHashes.push(key);
        } else {
          remainingBlobs++;
        }
      }
    };

    wsReq.onsuccess = () => {
      wsEntries = (wsReq.result as WorkspaceManifestEntry[]) ?? [];
      maybeSweep();
    };
    snapReq.onsuccess = () => {
      snaps = (snapReq.result as WorkspaceSnapshot[]) ?? [];
      maybeSweep();
    };
    blobKeysReq.onsuccess = () => {
      blobKeys = (blobKeysReq.result as string[]) ?? [];
      maybeSweep();
    };

    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("IDB blob GC failed"));
    tx.onabort = () => reject(tx.error ?? new Error("IDB blob GC aborted"));
  });

  return { deletedHashes, remainingBlobs };
}

export async function clearPersistedSnapshots(): Promise<void> {
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction([STORE_SNAPSHOTS, STORE_KV], "readwrite");
      tx.objectStore(STORE_SNAPSHOTS).clear();
      tx.objectStore(STORE_KV).delete("snapshots:v2");
      tx.objectStore(STORE_KV).delete("snapshots:v1");
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // ignore cleanup failures
  }
}

export function loadPersistedConversation(): Promise<PersistedConversationRecord | null> {
  return kvGet<PersistedConversationRecord>("conversation:v1");
}

export function savePersistedConversation(record: PersistedConversationRecord): Promise<void> {
  return kvSet("conversation:v1", record);
}

export function clearPersistedConversation(): Promise<void> {
  return kvDelete("conversation:v1");
}

export function loadPersistedThreads(): Promise<ThreadRecord[] | null> {
  return kvGet<ThreadRecord[]>("threads:v1");
}

export function savePersistedThreads(threads: ThreadRecord[]): Promise<void> {
  const sanitized = threads.slice(0, 30).map((t) => ({
    ...t,
    status: t.status === "running" ? ("idle" as const) : t.status,
    messages: t.messages.slice(-80).map((m) => ({ ...m, isStreaming: false })),
    nativeHistory: t.nativeHistory.slice(-60),
  }));
  return kvSet("threads:v1", sanitized);
}

export function clearPersistedThreads(): Promise<void> {
  return kvDelete("threads:v1");
}
