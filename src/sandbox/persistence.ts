import type { ChatMessage, WorkspaceSnapshot } from "../types";
import type { LlmConversationMessage } from "../agent/llmClient";
import type { ThreadRecord } from "../controlPlane/contracts";

const DB_NAME = "browser-claude-code-db";
const DB_VERSION = 1;
const STORE_KV = "kv";

export interface PersistedFileEntry {
  bytes: Uint8Array;
  mode: number;
}

export interface PersistedWorkspaceRecord {
  files: Record<string, PersistedFileEntry>;
  baseline: Record<string, string>;
  repoName: string | null;
  savedAt: number;
}

export interface PersistedConversationRecord {
  messages: ChatMessage[];
  history: LlmConversationMessage[];
  savedAt: number;
}

let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (typeof indexedDB === "undefined") {
    return Promise.reject(new Error("IndexedDB unavailable"));
  }
  if (!dbPromise) {
    dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_KV)) {
          db.createObjectStore(STORE_KV);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error ?? new Error("Failed to open IndexedDB"));
    });
  }
  return dbPromise;
}

async function kvGet<T>(key: string): Promise<T | null> {
  try {
    const db = await openDb();
    return await new Promise<T | null>((resolve, reject) => {
      const tx = db.transaction(STORE_KV, "readonly");
      const req = tx.objectStore(STORE_KV).get(key);
      req.onsuccess = () => resolve((req.result as T | undefined) ?? null);
      req.onerror = () => reject(req.error);
    });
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

export function loadPersistedWorkspace(): Promise<PersistedWorkspaceRecord | null> {
  return kvGet<PersistedWorkspaceRecord>("workspace:v1");
}

export function savePersistedWorkspace(record: PersistedWorkspaceRecord): Promise<void> {
  return kvSet("workspace:v1", record);
}

export function clearPersistedWorkspace(): Promise<void> {
  return kvDelete("workspace:v1");
}

export function loadPersistedSnapshots(): Promise<WorkspaceSnapshot[] | null> {
  return kvGet<WorkspaceSnapshot[]>("snapshots:v1");
}

export function savePersistedSnapshots(snapshots: WorkspaceSnapshot[]): Promise<void> {
  return kvSet("snapshots:v1", snapshots.slice(-20));
}

export function clearPersistedSnapshots(): Promise<void> {
  return kvDelete("snapshots:v1");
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
