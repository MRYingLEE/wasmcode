import type { MemoryFs } from "unkernel/web";
import { computeWorkspaceChanges } from "../agent/gitPatch";
import type {
  FileNode,
  PersistenceStatus,
  WorkspaceEntry,
  WorkspaceFileChange,
  WorkspaceManifestEntry,
  WorkspaceSnapshot,
  WorkspaceSnapshotEntry,
} from "../types";
import {
  clearPersistedWorkspace,
  collectUnreferencedIdbBlobs,
  computeWorkspacePersistenceDelta,
  loadBlobsByHashes,
  loadPersistedSnapshots,
  loadPersistedWorkspaceV2,
  saveSnapshotDelta,
  saveWorkspaceDelta,
  type PersistenceWriteStats,
  type SnapshotWriteStats,
  type StorageErrorInfo,
} from "./persistence";
import {
  extractTextFiles,
  hashBytes,
  isInternalWorkspaceEntry,
  normalizeSnapshotEntry,
  normalizeSnapshotMap,
} from "./workspaceArchive";

export const MAX_IN_MEMORY_SNAPSHOTS = 30;
export const MAX_PERSISTED_SNAPSHOTS = 20;

const textDecoder = new TextDecoder("utf-8", { fatal: false });

export type PersistenceListener = (status: PersistenceStatus, savedAt: number | null) => void;
export type SnapshotsListener = (snapshots: WorkspaceSnapshot[]) => void;
export type FsChangeListener = () => void;

export interface RestoreExecutorContext {
  entries: Record<string, WorkspaceEntry>;
  preserveGit: boolean;
  clearFirst: boolean;
}

/**
 * Optional host/VM executor for applying entries to `/workspace` (e.g., atomic same-FS tar swap
 * inside the live Linux VM). When omitted, `WorkspaceStorage` applies directly to `MemoryFs`.
 */
export type RestoreExecutor = (ctx: RestoreExecutorContext) => Promise<void>;

export interface HydrateResult {
  restored: boolean;
  repoName: string | null;
  missingBlobs: Array<{ path: string; hash: string }>;
  snapshots: WorkspaceSnapshot[];
  error?: StorageErrorInfo;
  snapshotError?: StorageErrorInfo;
}

/**
 * Single owner of workspace storage state:
 * - Content-addressed SHA-256 `blobStore` + IndexedDB `blobs` / `ws_entries` / `snapshots`
 * - Per-path generation counter preventing stale manifest/text cache entries across awaits
 * - Retained snapshot list (30 in memory, 20 persisted) pinned atomically at creation time
 * - Single FIFO serialized async queue ordering flush, snapshot, restore, ingest, and GC
 * - Restores hold off debounced flushes until commit or rollback completes
 */
export class WorkspaceStorage {
  private readonly memFs: MemoryFs;
  private readonly onLog: (line: string) => void;
  private readonly debounceMs: number;

  private baseline: Record<string, string> = {};
  private repoName: string | null = null;
  private hydrated = false;

  private persistenceStatus: PersistenceStatus = "idle";
  private lastSavedAt: number | null = null;
  private persistTimer: ReturnType<typeof setTimeout> | null = null;
  private persistenceLocked = false;

  private blobStore = new Map<string, Uint8Array>();
  private persistedBlobHashes = new Set<string>();
  private lastPersistedManifest: Record<string, WorkspaceManifestEntry> = {};
  private retainedSnapshots: WorkspaceSnapshot[] = [];
  private persistedSnapshotIds = new Set<string>();
  private snapshotsHydrated = false;
  private snapSeq = 0;
  private lastSnapshotCreatedAt = 0;
  private lastSnapshotWriteStats: SnapshotWriteStats | null = null;

  // Per-path generation counter for race-free manifest & text caches
  private nextGenSeq = 1;
  private globalPathGen = 0;
  private pathGeneration = new Map<string, number>();

  private manifestCache = new Map<
    string,
    { gen: number; size: number; mtimeMs: number; mode: number; entry: WorkspaceManifestEntry }
  >();
  private textCache = new Map<
    string,
    { gen: number; size: number; mtimeMs: number; isBinary: boolean; text?: string }
  >();

  // Single FIFO serialized operation queue + restore barrier
  private queueTail: Promise<unknown> = Promise.resolve();
  private restoreDepth = 0;
  private dirtyDuringRestore = false;

  private persistenceListeners = new Set<PersistenceListener>();
  private snapshotsListeners = new Set<SnapshotsListener>();
  private fsListeners = new Set<FsChangeListener>();
  private unsubMemFs: (() => void) | null = null;

  constructor(opts: {
    memFs: MemoryFs;
    onLog?: (line: string) => void;
    debounceMs?: number;
  }) {
    this.memFs = opts.memFs;
    this.onLog = opts.onLog ?? (() => {});
    this.debounceMs = opts.debounceMs ?? 280;

    this.unsubMemFs = this.memFs.onChange((change) => {
      this.bumpPathGen(change.path);
      if (change.to) this.bumpPathGen(change.to);
      if (this.restoreDepth > 0) {
        this.dirtyDuringRestore = true;
        return;
      }
      this.emitFsChange(true);
    });
  }

  public dispose(): void {
    if (this.persistTimer !== null) {
      globalThis.clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    if (this.unsubMemFs) {
      this.unsubMemFs();
      this.unsubMemFs = null;
    }
  }

  /** Serialize every async storage mutation through one FIFO promise chain. */
  private enqueue<T>(op: () => Promise<T>): Promise<T> {
    const run = this.queueTail.then(op, op);
    this.queueTail = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  // ---- Listeners ----

  public onPersistence(fn: PersistenceListener): () => void {
    this.persistenceListeners.add(fn);
    fn(this.persistenceStatus, this.lastSavedAt);
    return () => this.persistenceListeners.delete(fn);
  }

  public onSnapshots(fn: SnapshotsListener): () => void {
    this.snapshotsListeners.add(fn);
    fn([...this.retainedSnapshots]);
    return () => this.snapshotsListeners.delete(fn);
  }

  public onFsChange(fn: FsChangeListener): () => void {
    this.fsListeners.add(fn);
    return () => this.fsListeners.delete(fn);
  }

  private emitPersistence(status: PersistenceStatus, savedAt: number | null): void {
    this.persistenceStatus = status;
    this.lastSavedAt = savedAt;
    for (const fn of this.persistenceListeners) fn(status, savedAt);
  }

  private emitSnapshots(): void {
    const copy = [...this.retainedSnapshots];
    for (const fn of this.snapshotsListeners) fn(copy);
  }

  public emitFsChange(persist = true): void {
    for (const fn of this.fsListeners) fn();
    if (persist) {
      this.schedulePersist();
    }
  }

  // ---- Accessors ----

  public getPersistenceInfo(): { status: PersistenceStatus; savedAt: number | null } {
    return { status: this.persistenceStatus, savedAt: this.lastSavedAt };
  }

  public isPersistenceLocked(): boolean {
    return this.persistenceLocked;
  }

  public getSnapshots(): WorkspaceSnapshot[] {
    return [...this.retainedSnapshots];
  }

  public getLastSnapshotWriteStats(): SnapshotWriteStats | null {
    return this.lastSnapshotWriteStats;
  }

  private nextSnapshotMeta(label: string): { id: string; label: string; createdAt: number } {
    const now = Date.now();
    const createdAt = now > this.lastSnapshotCreatedAt ? now : this.lastSnapshotCreatedAt + 1;
    this.lastSnapshotCreatedAt = createdAt;
    return {
      id: `snap_${createdAt}_${++this.snapSeq}_${Math.random().toString(36).slice(2, 6)}`,
      label,
      createdAt,
    };
  }

  public getRepoName(): string | null {
    return this.repoName;
  }

  public getBaseline(): Record<string, string> {
    return { ...this.baseline };
  }

  public setBaselineAndRepo(baseline: Record<string, string>, repoName: string | null): void {
    this.baseline = { ...baseline };
    this.repoName = repoName;
  }

  public resetBaselineToCurrent(): void {
    this.baseline = this.flattenWorkspaceFiles();
    this.emitFsChange(true);
  }

  public getBlobStoreStats(): { blobCount: number; totalBytes: number } {
    let totalBytes = 0;
    for (const b of this.blobStore.values()) totalBytes += b.byteLength;
    return { blobCount: this.blobStore.size, totalBytes };
  }

  // ---- Per-path generation tracking (Item 4) ----

  public getPathGen(relPath: string): number {
    let g = this.globalPathGen;
    const direct = this.pathGeneration.get(relPath);
    if (direct !== undefined && direct > g) g = direct;
    let idx = relPath.indexOf("/");
    while (idx !== -1) {
      const ancestor = relPath.slice(0, idx);
      const ag = this.pathGeneration.get(ancestor);
      if (ag !== undefined && ag > g) g = ag;
      idx = relPath.indexOf("/", idx + 1);
    }
    return g;
  }

  public bumpPathGen(memPath?: string): void {
    const g = ++this.nextGenSeq;
    if (!memPath || memPath === "/") {
      this.globalPathGen = g;
      this.pathGeneration.clear();
      this.manifestCache.clear();
      this.textCache.clear();
      return;
    }
    const clean = memPath.replace(/^\/+/, "").replace(/\/+$/, "");
    if (!clean) {
      this.globalPathGen = g;
      this.pathGeneration.clear();
      this.manifestCache.clear();
      this.textCache.clear();
      return;
    }
    this.pathGeneration.set(clean, g);
    const prefix = `${clean}/`;
    for (const key of this.manifestCache.keys()) {
      if (key === clean || key.startsWith(prefix)) {
        this.manifestCache.delete(key);
      }
    }
    for (const key of this.textCache.keys()) {
      if (key === clean || key.startsWith(prefix)) {
        this.textCache.delete(key);
      }
    }
    for (const key of this.pathGeneration.keys()) {
      if (key.startsWith(prefix)) {
        this.pathGeneration.set(key, g);
      }
    }
  }

  // ---- Path helpers & direct MemoryFs mutations ----

  public toMemPath(guestPath: string): string | null {
    const cleaned = guestPath.replace(/\/+/g, "/");
    if (cleaned === "/workspace" || cleaned === "/workspace/") return "/";
    if (cleaned.startsWith("/workspace/")) {
      return cleaned.slice("/workspace".length);
    }
    if (!cleaned.startsWith("/")) {
      return "/" + cleaned;
    }
    return null;
  }

  public isWorkspacePath(guestPath: string): boolean {
    return this.toMemPath(guestPath) !== null;
  }

  public readWorkspaceFile(guestPath: string): string | null {
    const mp = this.toMemPath(guestPath);
    if (!mp) return null;
    if (!this.memFs.exists(mp)) return null;
    const st = this.memFs.stat(mp);
    if (!st || st.type !== "file") return null;
    return this.memFs.readText(mp);
  }

  public writeWorkspaceFile(guestPath: string, content: string, mode?: number): void {
    const mp = this.toMemPath(guestPath);
    if (!mp) throw new Error(`Path is outside /workspace: ${guestPath}`);
    const effMode = mode ?? (mp.endsWith(".sh") ? 0o755 : 0o644);
    this.memFs.writeFile(mp, content, { mode: effMode });
    this.bumpPathGen(mp);
    this.emitFsChange(true);
  }

  public writeWorkspaceBytes(guestPath: string, bytes: Uint8Array, mode = 0o644): void {
    const mp = this.toMemPath(guestPath);
    if (!mp) throw new Error(`Path is outside /workspace: ${guestPath}`);
    this.memFs.writeFile(mp, new Uint8Array(bytes), { mode });
    this.bumpPathGen(mp);
    this.emitFsChange(true);
  }

  public chmodWorkspacePath(guestPath: string, mode: number): void {
    const mp = this.toMemPath(guestPath);
    if (!mp) throw new Error(`Path is outside /workspace: ${guestPath}`);
    this.memFs.setattr(mp, { mode: mode & 0o7777 });
    this.bumpPathGen(mp);
    this.emitFsChange(true);
  }

  public renameWorkspacePath(fromGuestPath: string, toGuestPath: string): void {
    const fromMp = this.toMemPath(fromGuestPath);
    const toMp = this.toMemPath(toGuestPath);
    if (!fromMp || !toMp) {
      throw new Error(`Path is outside /workspace: ${fromGuestPath} -> ${toGuestPath}`);
    }
    this.memFs.rename(fromMp, toMp);
    this.bumpPathGen(fromMp);
    this.bumpPathGen(toMp);
    this.emitFsChange(true);
  }

  public writeWorkspaceLink(guestPath: string, target: string): void {
    const mp = this.toMemPath(guestPath);
    if (!mp) throw new Error(`Path is outside /workspace: ${guestPath}`);
    this.memFs.writeLink(mp, target);
    this.bumpPathGen(mp);
    this.emitFsChange(true);
  }

  public mkdirpWorkspace(guestPath: string, mode = 0o755): void {
    const mp = this.toMemPath(guestPath);
    if (!mp) throw new Error(`Path is outside /workspace: ${guestPath}`);
    this.memFs.mkdirp(mp, { mode });
    this.bumpPathGen(mp);
    this.emitFsChange(true);
  }

  public deleteWorkspacePath(guestPath: string): void {
    const mp = this.toMemPath(guestPath);
    if (!mp || mp === "/") return;
    this.memFs.rm(mp, { recursive: true, force: true });
    this.bumpPathGen(mp);
    this.emitFsChange(true);
  }

  public clearMemFsOnly(): void {
    for (const entry of this.memFs.readdir("/")) {
      this.memFs.rm("/" + entry.name, { recursive: true, force: true });
    }
    this.bumpPathGen();
  }

  public seedFiles(files: Record<string, string>, repoName: string | null = null): void {
    this.clearMemFsOnly();
    for (const [relPath, content] of Object.entries(files)) {
      const normalized = "/" + relPath.replace(/^\/+/, "");
      const mode = normalized.endsWith(".sh") ? 0o755 : 0o644;
      this.memFs.writeFile(normalized, content, { mode });
    }
    this.baseline = { ...files };
    this.repoName = repoName;
    this.bumpPathGen();
  }

  public listWorkspaceTree(): FileNode[] {
    const walk = (memDir: string): FileNode[] => {
      let entries;
      try {
        entries = this.memFs.readdir(memDir);
      } catch {
        return [];
      }
      const nodes: FileNode[] = [];
      for (const entry of entries) {
        if (memDir === "/" && isInternalWorkspaceEntry(entry.name)) continue;
        if (entry.name === ".git") continue;
        const childMem = memDir === "/" ? `/${entry.name}` : `${memDir}/${entry.name}`;
        const guestPath = `/workspace${childMem}`;
        if (entry.type === "dir") {
          nodes.push({
            name: entry.name,
            path: guestPath,
            kind: "dir",
            children: walk(childMem),
          });
        } else {
          const st = this.memFs.stat(childMem);
          nodes.push({
            name: entry.name,
            path: guestPath,
            kind: "file",
            size: st?.size ?? 0,
          });
        }
      }
      nodes.sort((a, b) => {
        if (a.kind !== b.kind) return a.kind === "dir" ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
      return nodes;
    };
    return walk("/");
  }

  /**
   * Read UTF-8 text files in /workspace for Changes/diff computation without copying
   * binary files (cached by generation + size + mtimeMs so untouched binaries incur zero reads).
   */
  public flattenWorkspaceFiles(): Record<string, string> {
    const out: Record<string, string> = {};
    const walk = (memDir: string) => {
      for (const entry of this.memFs.readdir(memDir)) {
        if (memDir === "/" && isInternalWorkspaceEntry(entry.name)) continue;
        if (entry.name === ".git") continue;
        const childMem = memDir === "/" ? `/${entry.name}` : `${memDir}/${entry.name}`;
        if (entry.type === "dir") {
          walk(childMem);
        } else if (entry.type === "file") {
          const relPath = childMem.slice(1);
          try {
            const gen = this.getPathGen(relPath);
            const st = this.memFs.stat(childMem);
            const size = st?.size ?? 0;
            const mtimeMs = st?.mtimeMs ?? -1;
            const cached = this.textCache.get(relPath);
            if (cached && cached.gen === gen && cached.size === size && cached.mtimeMs === mtimeMs) {
              if (!cached.isBinary && cached.text !== undefined) {
                out[relPath] = cached.text;
              }
              continue;
            }
            const bytes = this.memFs.readFile(childMem);
            if (bytes.includes(0)) {
              this.textCache.set(relPath, { gen, size, mtimeMs, isBinary: true });
              continue;
            }
            const text = textDecoder.decode(bytes);
            this.textCache.set(relPath, { gen, size, mtimeMs, isBinary: false, text });
            out[relPath] = text;
          } catch {
            // skip unreadable files
          }
        }
      }
    };
    walk("/");
    return out;
  }

  public getWorkspaceChanges(): WorkspaceFileChange[] {
    return computeWorkspaceChanges(this.baseline, this.flattenWorkspaceFiles());
  }

  // ---- Scheduling ----

  public schedulePersist(): void {
    if (this.persistenceLocked) return;
    if (this.restoreDepth > 0) {
      this.dirtyDuringRestore = true;
      return;
    }
    if (this.persistTimer !== null) {
      globalThis.clearTimeout(this.persistTimer);
    }
    this.emitPersistence("saving", this.lastSavedAt);
    this.persistTimer = globalThis.setTimeout(() => {
      this.persistTimer = null;
      void this.flushToIdb();
    }, this.debounceMs);
  }

  private cancelPendingPersistTimer(): void {
    if (this.persistTimer !== null) {
      globalThis.clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
  }

  // ---- Internal unlocked helpers (MUST be called only inside `this.enqueue`) ----

  private collectManifestHashes(
    manifest: Record<string, WorkspaceManifestEntry>,
    target: Set<string>
  ): void {
    for (const entry of Object.values(manifest)) {
      if (entry.kind === "file") target.add(entry.hash);
    }
  }

  private computeOrphanedIdbBlobs(
    candidateHashes: Iterable<string>,
    liveManifest: Record<string, WorkspaceManifestEntry>,
    persistedSnapshots: WorkspaceSnapshot[]
  ): string[] {
    if (!this.snapshotsHydrated) return [];
    const candidates = Array.from(new Set(candidateHashes)).filter((h) =>
      this.persistedBlobHashes.has(h)
    );
    if (candidates.length === 0) return [];

    const referenced = new Set<string>();
    this.collectManifestHashes(liveManifest, referenced);
    for (const snap of persistedSnapshots) {
      if (snap.manifest) this.collectManifestHashes(snap.manifest, referenced);
    }
    return candidates.filter((h) => !referenced.has(h));
  }

  private pruneInMemoryBlobsUnlocked(
    liveManifest?: Record<string, WorkspaceManifestEntry>
  ): number {
    const referenced = new Set<string>();
    if (liveManifest) this.collectManifestHashes(liveManifest, referenced);
    this.collectManifestHashes(this.lastPersistedManifest, referenced);
    for (const snap of this.retainedSnapshots) {
      if (snap.manifest) this.collectManifestHashes(snap.manifest, referenced);
    }
    let deleted = 0;
    for (const hash of this.blobStore.keys()) {
      if (!referenced.has(hash)) {
        this.blobStore.delete(hash);
        deleted++;
      }
    }
    return deleted;
  }

  /**
   * Capture a SHA-256 content-addressed manifest of `/workspace`.
   * Checks per-path generation before and after each async hash so a concurrent
   * same-size / same-ms rewrite can NEVER poison `manifestCache` with a stale hash.
   */
  private async captureManifestUnlocked(opts?: {
    includeGit?: boolean;
  }): Promise<{ manifest: Record<string, WorkspaceManifestEntry>; sawConcurrentMutation: boolean }> {
    const includeGit = opts?.includeGit ?? false;
    const out: Record<string, WorkspaceManifestEntry> = {};
    const toHash: Array<{ relPath: string; childMem: string }> = [];
    let sawConcurrentMutation = false;

    const walk = (memDir: string): number => {
      const entries = this.memFs.readdir(memDir);
      let childCount = 0;
      for (const entry of entries) {
        if (memDir === "/" && isInternalWorkspaceEntry(entry.name)) continue;
        if (!includeGit && entry.name === ".git") continue;
        childCount++;
        const childMem = memDir === "/" ? `/${entry.name}` : `${memDir}/${entry.name}`;
        const relPath = childMem.slice(1);

        if (entry.type === "dir") {
          const subCount = walk(childMem);
          if (subCount === 0) {
            const st = this.memFs.stat(childMem);
            out[relPath] = { kind: "dir", mode: ((st?.mode ?? 0o755) & 0o7777) || 0o755 };
          }
        } else if (entry.type === "symlink") {
          try {
            const target = this.memFs.readlink(childMem);
            out[relPath] = { kind: "symlink", target };
          } catch {
            // skip unreadable symlink
          }
        } else if (entry.type === "file") {
          try {
            const gen = this.getPathGen(relPath);
            const st = this.memFs.stat(childMem);
            const size = st?.size ?? 0;
            const mtimeMs = st?.mtimeMs ?? -1;
            const mode = ((st?.mode ?? 0o644) & 0o7777) || 0o644;
            const cached = this.manifestCache.get(relPath);

            if (
              cached &&
              cached.gen === gen &&
              cached.size === size &&
              cached.mtimeMs === mtimeMs &&
              cached.mode === mode &&
              cached.entry.kind === "file" &&
              this.blobStore.has(cached.entry.hash)
            ) {
              out[relPath] = cached.entry;
              continue;
            }
            toHash.push({ relPath, childMem });
          } catch {
            // skip unreadable entry
          }
        }
      }
      return childCount;
    };

    walk("/");

    const BATCH_SIZE = 128;
    for (let i = 0; i < toHash.length; i += BATCH_SIZE) {
      const batch = toHash.slice(i, i + BATCH_SIZE);
      await Promise.all(
        batch.map(async (item) => {
          try {
            // Capture generation, stat, and a private byte copy synchronously BEFORE awaiting SHA-256
            const genBefore = this.getPathGen(item.relPath);
            const st = this.memFs.stat(item.childMem);
            if (!st || st.type !== "file") {
              sawConcurrentMutation = true;
              return;
            }
            const size = st.size ?? 0;
            const mtimeMs = st.mtimeMs ?? -1;
            const mode = ((st.mode ?? 0o644) & 0o7777) || 0o644;
            const bytesCopy = new Uint8Array(this.memFs.readFile(item.childMem));

            const hash = await hashBytes(bytesCopy);
            if (!this.blobStore.has(hash)) {
              this.blobStore.set(hash, bytesCopy);
            }
            const mEntry: WorkspaceManifestEntry = {
              kind: "file",
              hash,
              size: bytesCopy.byteLength,
              mode,
            };
            out[item.relPath] = mEntry;

            // Only cache if the path did NOT mutate while SHA-256 was awaiting
            if (this.getPathGen(item.relPath) === genBefore) {
              this.manifestCache.set(item.relPath, {
                gen: genBefore,
                size,
                mtimeMs,
                mode,
                entry: mEntry,
              });
            } else {
              sawConcurrentMutation = true;
            }
          } catch {
            sawConcurrentMutation = true;
          }
        })
      );
    }

    return { manifest: out, sawConcurrentMutation };
  }

  private async ingestSnapshotsUnlocked(
    snapshots: WorkspaceSnapshot[]
  ): Promise<WorkspaceSnapshot[]> {
    const out: WorkspaceSnapshot[] = [];
    for (const snap of snapshots) {
      if (snap.manifest) {
        out.push(snap);
        continue;
      }
      const manifest: Record<string, WorkspaceManifestEntry> = {};
      const entries = Object.entries(snap.files ?? {});
      const BATCH_SIZE = 128;
      for (let i = 0; i < entries.length; i += BATCH_SIZE) {
        const batch = entries.slice(i, i + BATCH_SIZE);
        await Promise.all(
          batch.map(async ([rawPath, rawEntry]) => {
            const clean = rawPath.replace(/^\/+/, "").replace(/\/+$/, "");
            if (!clean || clean === ".git" || clean.startsWith(".git/")) return;
            if (isInternalWorkspaceEntry(clean.split("/")[0])) return;
            const norm = normalizeSnapshotEntry(clean, rawEntry);
            if (norm.kind === "symlink") {
              manifest[clean] = { kind: "symlink", target: norm.target };
            } else if (norm.kind === "dir") {
              manifest[clean] = { kind: "dir", mode: norm.mode };
            } else {
              const hash = await hashBytes(norm.bytes);
              if (!this.blobStore.has(hash)) {
                this.blobStore.set(hash, norm.bytes);
              }
              manifest[clean] = {
                kind: "file",
                hash,
                size: norm.bytes.byteLength,
                mode: norm.mode,
              };
            }
          })
        );
      }
      out.push({
        id: snap.id,
        label: snap.label,
        createdAt: snap.createdAt,
        manifest,
      });
    }
    return out;
  }

  /**
   * Persist retained snapshots delta + unseen blobs, failing loudly if any required blob is missing.
   */
  private async persistRetainedSnapshotsUnlocked(
    nextSnapshots: WorkspaceSnapshot[]
  ): Promise<SnapshotWriteStats> {
    const normalized = await this.ingestSnapshotsUnlocked(nextSnapshots);
    const prevPersisted = this.retainedSnapshots.slice(-MAX_PERSISTED_SNAPSHOTS);
    const nextRetained = normalized.slice(-MAX_IN_MEMORY_SNAPSHOTS);
    const toPersist = nextRetained.slice(-MAX_PERSISTED_SNAPSHOTS);
    const toPersistIds = new Set(toPersist.map((s) => s.id));

    const putSnapshots = toPersist.filter((s) => !this.persistedSnapshotIds.has(s.id));
    const deleteSnapshotIds: string[] = [];
    for (const oldId of this.persistedSnapshotIds) {
      if (!toPersistIds.has(oldId)) {
        deleteSnapshotIds.push(oldId);
      }
    }

    const evictedHashes = new Set<string>();
    const deleteIdSet = new Set(deleteSnapshotIds);
    for (const prevSnap of prevPersisted) {
      if (deleteIdSet.has(prevSnap.id) && prevSnap.manifest) {
        this.collectManifestHashes(prevSnap.manifest, evictedHashes);
      }
    }

    const newBlobs: Array<[string, Uint8Array]> = [];
    const seen = new Set<string>();
    const missingForPersist: string[] = [];

    for (const snap of putSnapshots) {
      if (!snap.manifest) continue;
      for (const [relPath, entry] of Object.entries(snap.manifest)) {
        if (
          entry.kind === "file" &&
          !this.persistedBlobHashes.has(entry.hash) &&
          !seen.has(entry.hash)
        ) {
          const bytes = this.blobStore.get(entry.hash);
          if (!bytes) {
            missingForPersist.push(`${relPath} (${entry.hash})`);
            continue;
          }
          newBlobs.push([entry.hash, bytes]);
          seen.add(entry.hash);
        }
      }
    }

    if (missingForPersist.length > 0) {
      throw new Error(
        `Cannot persist snapshot: missing ${missingForPersist.length} content blob(s) in memory (${missingForPersist.slice(0, 3).join(", ")})`
      );
    }

    // Pin in memory BEFORE awaiting IDB so snapshots remain protected even if IDB write fails
    this.retainedSnapshots = nextRetained;
    this.snapshotsHydrated = true;
    this.emitSnapshots();

    if (this.persistenceLocked) {
      return {
        blobsWritten: 0,
        bytesWritten: 0,
        blobsDeleted: 0,
        snapshotsPut: 0,
        snapshotsDeleted: 0,
        manifestBytes: 0,
      };
    }

    const deleteBlobHashes = this.computeOrphanedIdbBlobs(
      evictedHashes,
      this.lastPersistedManifest,
      toPersist
    );

    // If a blob is being evicted from IDB (past the 20-persisted cap) while still referenced by
    // a RAM-only snapshot (21..30), hydrate it into RAM blobStore BEFORE deleting it from IDB.
    if (deleteBlobHashes.length > 0 && nextRetained.length > MAX_PERSISTED_SNAPSHOTS) {
      const ramOnlySnaps = nextRetained.slice(0, nextRetained.length - MAX_PERSISTED_SNAPSHOTS);
      const ramOnlyHashes = new Set<string>();
      for (const s of ramOnlySnaps) {
        if (s.manifest) this.collectManifestHashes(s.manifest, ramOnlyHashes);
      }
      const needHydrateToRam = deleteBlobHashes.filter(
        (h) => ramOnlyHashes.has(h) && !this.blobStore.has(h)
      );
      if (needHydrateToRam.length > 0) {
        const fetched = await loadBlobsByHashes(needHydrateToRam);
        for (const [h, bytes] of fetched.entries()) {
          this.blobStore.set(h, bytes);
        }
      }
    }

    const stats = await saveSnapshotDelta({
      putSnapshots,
      deleteSnapshotIds,
      newBlobs,
      deleteBlobHashes,
    });
    this.lastSnapshotWriteStats = stats;

    for (const snap of putSnapshots) {
      this.persistedSnapshotIds.add(snap.id);
    }
    for (const id of deleteSnapshotIds) {
      this.persistedSnapshotIds.delete(id);
    }
    for (const [hash] of newBlobs) {
      this.persistedBlobHashes.add(hash);
    }
    for (const hash of deleteBlobHashes) {
      this.persistedBlobHashes.delete(hash);
    }

    this.pruneInMemoryBlobsUnlocked();
    return stats;
  }

  private async flushToIdbUnlocked(): Promise<PersistenceWriteStats | null> {
    if (this.persistenceLocked) return null;
    try {
      const { manifest: nextManifest, sawConcurrentMutation } =
        await this.captureManifestUnlocked({ includeGit: true });
      const delta = computeWorkspacePersistenceDelta(
        this.lastPersistedManifest,
        nextManifest,
        this.blobStore,
        this.persistedBlobHashes
      );
      const deleteBlobHashes = this.computeOrphanedIdbBlobs(
        delta.dereferencedHashes,
        nextManifest,
        this.retainedSnapshots.slice(-MAX_PERSISTED_SNAPSHOTS)
      );
      const savedAt = Date.now();
      const stats = await saveWorkspaceDelta({
        puts: delta.puts,
        deletes: delta.deletes,
        newBlobs: delta.newBlobs,
        deleteBlobHashes,
        baseline: this.baseline,
        repoName: this.repoName,
        savedAt,
      });
      for (const [hash] of delta.newBlobs) {
        this.persistedBlobHashes.add(hash);
      }
      for (const hash of deleteBlobHashes) {
        this.persistedBlobHashes.delete(hash);
      }
      this.lastPersistedManifest = nextManifest;
      this.pruneInMemoryBlobsUnlocked(nextManifest);
      this.emitPersistence("saved", savedAt);
      if (sawConcurrentMutation) {
        this.schedulePersist();
      }
      return stats;
    } catch (err) {
      this.onLog(
        `[storage] Failed to persist /workspace: ${err instanceof Error ? err.message : String(err)}`
      );
      this.emitPersistence("error", this.lastSavedAt);
      return null;
    }
  }

  private refreshCacheAfterRestoreUnlocked(
    preserveGit: boolean,
    knownManifest?: Record<string, WorkspaceManifestEntry>
  ): void {
    const savedGitEntries = new Map<
      string,
      { gen: number; size: number; mtimeMs: number; mode: number; entry: WorkspaceManifestEntry }
    >();
    if (preserveGit) {
      for (const [k, v] of this.manifestCache.entries()) {
        if (k === ".git" || k.startsWith(".git/")) {
          savedGitEntries.set(k, v);
        }
      }
    }

    const newGlobalGen = ++this.nextGenSeq;
    this.globalPathGen = newGlobalGen;
    this.pathGeneration.clear();
    this.manifestCache.clear();
    this.textCache.clear();

    for (const [k, v] of savedGitEntries.entries()) {
      this.manifestCache.set(k, { ...v, gen: newGlobalGen });
    }

    if (knownManifest) {
      for (const [relPath, entry] of Object.entries(knownManifest)) {
        if (entry.kind !== "file" || !this.blobStore.has(entry.hash)) continue;
        const memPath = "/" + relPath.replace(/^\/+/, "");
        try {
          const st = this.memFs.stat(memPath);
          const actualMode = ((st?.mode ?? 0o644) & 0o7777) || 0o644;
          if (st && st.type === "file" && st.size === entry.size && actualMode === entry.mode) {
            this.manifestCache.set(relPath, {
              gen: newGlobalGen,
              size: st.size,
              mtimeMs: st.mtimeMs ?? -1,
              mode: actualMode,
              entry,
            });
          }
        } catch {
          // leave uncached so next manifest capture hashes it
        }
      }
    }
  }

  private async resolveSnapshotEntriesAsyncUnlocked(
    snap: WorkspaceSnapshot
  ): Promise<Record<string, WorkspaceEntry>> {
    if (!snap.manifest) {
      return normalizeSnapshotMap(snap.files ?? {});
    }
    const missingHashes: string[] = [];
    for (const entry of Object.values(snap.manifest)) {
      if (entry.kind === "file" && !this.blobStore.has(entry.hash)) {
        missingHashes.push(entry.hash);
      }
    }
    if (missingHashes.length > 0) {
      const fetched = await loadBlobsByHashes(missingHashes);
      for (const [hash, bytes] of fetched.entries()) {
        this.blobStore.set(hash, bytes);
        this.persistedBlobHashes.add(hash);
      }
    }
    const missingAfter = missingHashes.filter((h) => !this.blobStore.has(h));
    if (missingAfter.length > 0) {
      throw new Error(
        `Snapshot "${snap.label}" is missing ${missingAfter.length} stored content blob(s) in IndexedDB.`
      );
    }
    return this.materializeManifestSync(snap.manifest);
  }

  private async restoreEntriesUnlocked(
    rawFiles: Record<string, WorkspaceSnapshotEntry>,
    opts?: {
      preserveGit?: boolean;
      clearFirst?: boolean;
      knownManifest?: Record<string, WorkspaceManifestEntry>;
    },
    executor?: RestoreExecutor
  ): Promise<number> {
    const preserveGit = opts?.preserveGit ?? true;
    const clearFirst = opts?.clearFirst ?? true;
    const entries = normalizeSnapshotMap(rawFiles);
    const count = Object.keys(entries).length;

    this.cancelPendingPersistTimer();
    this.restoreDepth++;
    this.dirtyDuringRestore = false;
    try {
      if (executor) {
        await executor({ entries, preserveGit, clearFirst });
      } else {
        if (clearFirst) {
          for (const entry of this.memFs.readdir("/")) {
            if (isInternalWorkspaceEntry(entry.name)) continue;
            if (preserveGit && entry.name === ".git") continue;
            this.memFs.rm("/" + entry.name, { recursive: true, force: true });
          }
        }
        for (const [relPath, entry] of Object.entries(entries)) {
          const target = "/" + relPath;
          if (entry.kind === "symlink") {
            this.memFs.writeLink(target, entry.target);
          } else if (entry.kind === "dir") {
            this.memFs.mkdirp(target, { mode: entry.mode });
          } else {
            this.memFs.writeFile(target, new Uint8Array(entry.bytes), { mode: entry.mode });
          }
        }
      }
      this.refreshCacheAfterRestoreUnlocked(preserveGit, opts?.knownManifest);
      return count;
    } catch (err) {
      // Invalidate caches on failed/rolled-back restore so no stale hash survives
      this.bumpPathGen();
      throw err;
    } finally {
      this.restoreDepth--;
      if (this.restoreDepth === 0 && this.dirtyDuringRestore) {
        this.dirtyDuringRestore = false;
      }
    }
  }

  // ---- Public serialized API ----

  /**
   * Hydrate both persisted workspace AND snapshots atomically in one serialized operation.
   */
  public hydrate(opts?: { createInitialSnapshotLabel?: string }): Promise<HydrateResult> {
    return this.enqueue(async () => {
      if (this.hydrated) {
        return {
          restored: false,
          repoName: this.repoName,
          missingBlobs: [],
          snapshots: [...this.retainedSnapshots],
        };
      }
      this.hydrated = true;

      const [wsRes, snapRes] = await Promise.all([
        loadPersistedWorkspaceV2(),
        loadPersistedSnapshots(),
      ]);

      if (wsRes.error) {
        this.persistenceLocked = true;
        this.onLog(`[storage] ${wsRes.error.message}`);
        this.emitPersistence("error", this.lastSavedAt);
        return {
          restored: false,
          repoName: null,
          missingBlobs: wsRes.missingBlobs,
          snapshots: [...this.retainedSnapshots],
          error: wsRes.error,
          snapshotError: snapRes.error,
        };
      }

      if (snapRes.error) {
        this.persistenceLocked = true;
        this.onLog(`[storage] ${snapRes.error.message}`);
      }

      const record = wsRes.workspace;
      let restored = false;

      if (record && Object.keys(record.manifest).length > 0) {
        restored = true;
        for (const [hash, bytes] of record.blobs.entries()) {
          this.blobStore.set(hash, bytes);
          this.persistedBlobHashes.add(hash);
        }

        this.clearMemFsOnly();
        const genAfterClear = this.globalPathGen;
        const restoredManifest: Record<string, WorkspaceManifestEntry> = {};

        for (const [relPath, entry] of Object.entries(record.manifest)) {
          const normalized = "/" + relPath.replace(/^\/+/, "");
          if (entry.kind === "symlink") {
            this.memFs.writeLink(normalized, entry.target);
            restoredManifest[relPath] = entry;
          } else if (entry.kind === "dir") {
            this.memFs.mkdirp(normalized, { mode: entry.mode || 0o755 });
            restoredManifest[relPath] = entry;
          } else {
            const bytes = record.blobs.get(entry.hash);
            if (!bytes) {
              this.onLog(
                `[storage] Warning: missing content blob for /workspace/${relPath} (${entry.hash})`
              );
              continue;
            }
            const mode = entry.mode || 0o644;
            this.memFs.writeFile(normalized, bytes, { mode });
            restoredManifest[relPath] = entry;
            const st = this.memFs.stat(normalized);
            this.manifestCache.set(relPath, {
              gen: genAfterClear,
              size: st?.size ?? entry.size,
              mtimeMs: st?.mtimeMs ?? -1,
              mode: ((st?.mode ?? mode) & 0o7777) || 0o644,
              entry,
            });
          }
        }

        this.lastPersistedManifest = restoredManifest;
        this.baseline = { ...record.baseline };
        this.repoName = record.repoName ?? null;
        this.lastSavedAt = record.savedAt;
        this.emitPersistence(wsRes.missingBlobs.length > 0 ? "error" : "saved", record.savedAt);
        this.emitFsChange(false);
      } else if (!this.persistenceLocked) {
        this.schedulePersist();
      }

      // Register hydrated snapshots (and mark their hashes as persisted in IDB)
      if (snapRes.snapshots && snapRes.snapshots.length > 0) {
        const ingested = await this.ingestSnapshotsUnlocked(snapRes.snapshots);
        this.retainedSnapshots = ingested.slice(-MAX_IN_MEMORY_SNAPSHOTS);
        for (const s of this.retainedSnapshots) {
          if (s.createdAt > this.lastSnapshotCreatedAt) {
            this.lastSnapshotCreatedAt = s.createdAt;
          }
        }
        const persistedSlice = this.retainedSnapshots.slice(-MAX_PERSISTED_SNAPSHOTS);
        this.persistedSnapshotIds = new Set(persistedSlice.map((s) => s.id));
        for (const s of persistedSlice) {
          if (!s.manifest) continue;
          for (const e of Object.values(s.manifest)) {
            if (e.kind === "file") this.persistedBlobHashes.add(e.hash);
          }
        }
        this.snapshotsHydrated = true;
        this.emitSnapshots();
      } else if (!this.persistenceLocked) {
        this.snapshotsHydrated = true;
        if (opts?.createInitialSnapshotLabel) {
          const { manifest } = await this.captureManifestUnlocked({ includeGit: false });
          const initSnap: WorkspaceSnapshot = {
            ...this.nextSnapshotMeta(opts.createInitialSnapshotLabel),
            manifest,
          };
          await this.persistRetainedSnapshotsUnlocked([initSnap]);
        }
      }

      // Sweep any crash-leftover unreferenced IDB blobs once both stores are hydrated
      if (!this.persistenceLocked && this.snapshotsHydrated && restored) {
        try {
          const idbRes = await collectUnreferencedIdbBlobs();
          for (const h of idbRes.deletedHashes) {
            this.persistedBlobHashes.delete(h);
          }
          this.pruneInMemoryBlobsUnlocked();
        } catch {
          // non-fatal startup sweep
        }
      }

      return {
        restored,
        repoName: this.repoName,
        missingBlobs: wsRes.missingBlobs,
        snapshots: [...this.retainedSnapshots],
        snapshotError: snapRes.error,
      };
    });
  }

  public flushToIdb(): Promise<PersistenceWriteStats | null> {
    this.cancelPendingPersistTimer();
    return this.enqueue(() => this.flushToIdbUnlocked());
  }

  public captureWorkspaceManifest(opts?: {
    includeGit?: boolean;
  }): Promise<Record<string, WorkspaceManifestEntry>> {
    return this.enqueue(async () => {
      const { manifest } = await this.captureManifestUnlocked(opts);
      return manifest;
    });
  }

  public captureWorkspaceEntries(opts?: {
    includeGit?: boolean;
  }): Promise<Record<string, WorkspaceEntry>> {
    return this.enqueue(async () => {
      const { manifest } = await this.captureManifestUnlocked(opts);
      return this.materializeManifestSync(manifest);
    });
  }

  /**
   * Materialize a manifest from in-memory `blobStore`.
   * Fails loudly (throws) if any required content blob is missing — never silently skips files.
   */
  public materializeManifestSync(
    manifest: Record<string, WorkspaceManifestEntry>
  ): Record<string, WorkspaceEntry> {
    const out: Record<string, WorkspaceEntry> = {};
    const missing: string[] = [];
    for (const [relPath, entry] of Object.entries(manifest)) {
      if (entry.kind === "symlink") {
        out[relPath] = { kind: "symlink", target: entry.target };
      } else if (entry.kind === "dir") {
        out[relPath] = { kind: "dir", mode: entry.mode };
      } else {
        const bytes = this.blobStore.get(entry.hash);
        if (!bytes) {
          missing.push(`${relPath} (${entry.hash})`);
          continue;
        }
        out[relPath] = { kind: "file", bytes, mode: entry.mode };
      }
    }
    if (missing.length > 0) {
      throw new Error(
        `Missing ${missing.length} content blob(s) in memory: ${missing.slice(0, 3).join(", ")}`
      );
    }
    return out;
  }

  public resolveSnapshotEntries(snap: WorkspaceSnapshot): Record<string, WorkspaceEntry> {
    if (snap.manifest) {
      return this.materializeManifestSync(snap.manifest);
    }
    return normalizeSnapshotMap(snap.files ?? {});
  }

  public resolveSnapshotEntriesAsync(
    snap: WorkspaceSnapshot
  ): Promise<Record<string, WorkspaceEntry>> {
    return this.enqueue(() => this.resolveSnapshotEntriesAsyncUnlocked(snap));
  }

  /**
   * Atomically capture a workspace snapshot, pin it in `retainedSnapshots` (max 30),
   * emit to UI listeners, and persist the 1-record delta to IndexedDB in ONE serialized step.
   */
  public createSnapshot(label: string): Promise<WorkspaceSnapshot> {
    return this.enqueue(async () => {
      const { manifest } = await this.captureManifestUnlocked({ includeGit: false });
      const snap: WorkspaceSnapshot = {
        ...this.nextSnapshotMeta(label),
        manifest,
      };
      await this.persistRetainedSnapshotsUnlocked([...this.retainedSnapshots, snap]);
      return snap;
    });
  }

  /**
   * Ingest external/capsule snapshots, replace/append retained snapshots, pin blobs, and persist.
   */
  public ingestAndPersistSnapshots(snapshots: WorkspaceSnapshot[]): Promise<{
    snapshots: WorkspaceSnapshot[];
    stats: SnapshotWriteStats;
  }> {
    return this.enqueue(async () => {
      const stats = await this.persistRetainedSnapshotsUnlocked(snapshots);
      return { snapshots: [...this.retainedSnapshots], stats };
    });
  }

  public restoreEntries(
    rawFiles: Record<string, WorkspaceSnapshotEntry>,
    opts?: {
      preserveGit?: boolean;
      clearFirst?: boolean;
      knownManifest?: Record<string, WorkspaceManifestEntry>;
    },
    executor?: RestoreExecutor
  ): Promise<number> {
    return this.enqueue(() => this.restoreEntriesUnlocked(rawFiles, opts, executor));
  }

  /**
   * Atomically (optionally) save a "Before rewind" backup snapshot, resolve the target snapshot's
   * blobs from RAM/IDB, restore `/workspace` while holding off flushes, and flush the post-restore state.
   */
  public restoreSnapshot(
    snap: WorkspaceSnapshot,
    opts?: { backupLabel?: string; flushAfter?: boolean },
    executor?: RestoreExecutor
  ): Promise<{ backupSnapshot?: WorkspaceSnapshot }> {
    return this.enqueue(async () => {
      let backupSnapshot: WorkspaceSnapshot | undefined;
      if (opts?.backupLabel) {
        const { manifest } = await this.captureManifestUnlocked({ includeGit: false });
        backupSnapshot = {
          ...this.nextSnapshotMeta(opts.backupLabel),
          manifest,
        };
        await this.persistRetainedSnapshotsUnlocked([...this.retainedSnapshots, backupSnapshot]);
      }

      const entries = await this.resolveSnapshotEntriesAsyncUnlocked(snap);
      await this.restoreEntriesUnlocked(
        entries,
        { preserveGit: true, clearFirst: true, knownManifest: snap.manifest },
        executor
      );
      if (opts?.flushAfter !== false) {
        await this.flushToIdbUnlocked();
      }
      this.emitFsChange(false);
      return { backupSnapshot };
    });
  }

  public restoreFullState(
    files: Record<string, WorkspaceSnapshotEntry>,
    baseline: Record<string, string>,
    repoName: string | null,
    executor?: RestoreExecutor
  ): Promise<number> {
    return this.enqueue(async () => {
      const count = await this.restoreEntriesUnlocked(
        files,
        { preserveGit: true, clearFirst: true },
        executor
      );
      this.baseline = { ...baseline };
      this.repoName = repoName;
      await this.flushToIdbUnlocked();
      this.emitFsChange(false);
      return count;
    });
  }

  public replaceWithFiles(
    files: Record<string, { bytes: Uint8Array; mode: number }>,
    repoName: string | null,
    executor?: RestoreExecutor
  ): Promise<number> {
    return this.enqueue(async () => {
      const count = await this.restoreEntriesUnlocked(
        files,
        { preserveGit: false, clearFirst: true },
        executor
      );
      this.baseline = extractTextFiles(normalizeSnapshotMap(files));
      this.repoName = repoName;
      await this.flushToIdbUnlocked();
      this.emitFsChange(false);
      return count;
    });
  }

  public collectGarbage(): Promise<{
    idbDeleted: number;
    ramDeleted: number;
    idbRemaining: number;
    ramRemaining: number;
  }> {
    return this.enqueue(async () => {
      if (this.persistenceLocked) {
        return {
          idbDeleted: 0,
          ramDeleted: 0,
          idbRemaining: this.persistedBlobHashes.size,
          ramRemaining: this.blobStore.size,
        };
      }
      const idbRes = await collectUnreferencedIdbBlobs();
      for (const hash of idbRes.deletedHashes) {
        this.persistedBlobHashes.delete(hash);
      }
      const ramDeleted = this.pruneInMemoryBlobsUnlocked();
      return {
        idbDeleted: idbRes.deletedHashes.length,
        ramDeleted,
        idbRemaining: idbRes.remainingBlobs,
        ramRemaining: this.blobStore.size,
      };
    });
  }

  public reset(seedStarterFn: () => void, initialSnapshotLabel?: string): Promise<void> {
    return this.enqueue(async () => {
      this.cancelPendingPersistTimer();
      await clearPersistedWorkspace();
      this.persistenceLocked = false;
      this.blobStore.clear();
      this.persistedBlobHashes.clear();
      this.lastPersistedManifest = {};
      this.retainedSnapshots = [];
      this.persistedSnapshotIds.clear();
      this.snapshotsHydrated = true;
      seedStarterFn();
      await this.flushToIdbUnlocked();
      if (initialSnapshotLabel) {
        const { manifest } = await this.captureManifestUnlocked({ includeGit: false });
        const snap: WorkspaceSnapshot = {
          ...this.nextSnapshotMeta(initialSnapshotLabel),
          manifest,
        };
        await this.persistRetainedSnapshotsUnlocked([snap]);
      } else {
        this.emitSnapshots();
      }
      this.emitFsChange(false);
    });
  }
}
