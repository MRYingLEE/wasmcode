import type { WorkspaceFileChange } from "../types";

// Minimal ambient types for the File System Access API (Chromium)
interface FsWritableStream {
  write(data: string | Uint8Array): Promise<void>;
  close(): Promise<void>;
}

interface FsFileHandle {
  kind: "file";
  name: string;
  getFile(): Promise<File>;
  createWritable(): Promise<FsWritableStream>;
}

export interface FsDirectoryHandle {
  kind: "directory";
  name: string;
  values(): AsyncIterable<FsFileHandle | FsDirectoryHandle>;
  getDirectoryHandle(name: string, opts?: { create?: boolean }): Promise<FsDirectoryHandle>;
  getFileHandle(name: string, opts?: { create?: boolean }): Promise<FsFileHandle>;
  removeEntry(name: string, opts?: { recursive?: boolean }): Promise<void>;
  queryPermission?: (desc: { mode: "read" | "readwrite" }) => Promise<PermissionState>;
  requestPermission?: (desc: { mode: "read" | "readwrite" }) => Promise<PermissionState>;
}

const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  ".next",
  ".nuxt",
  "__pycache__",
  ".venv",
  "venv",
  "target",
  ".cache",
]);

const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_TOTAL_FILES = 1200;

export function supportsDirectoryPicker(): boolean {
  return typeof window !== "undefined" && "showDirectoryPicker" in window;
}

export async function openLocalDirectory(): Promise<{
  handle: FsDirectoryHandle;
  name: string;
  files: Record<string, { bytes: Uint8Array; mode: number }>;
  skipped: number;
}> {
  const picker = (
    window as unknown as {
      showDirectoryPicker?: (opts?: { mode?: "read" | "readwrite" }) => Promise<FsDirectoryHandle>;
    }
  ).showDirectoryPicker;
  if (!picker) {
    throw new Error("File System Access API is not supported in this browser.");
  }

  const handle = await picker({ mode: "readwrite" });
  const files: Record<string, { bytes: Uint8Array; mode: number }> = {};
  let count = 0;
  let skipped = 0;

  const walk = async (dir: FsDirectoryHandle, prefix: string) => {
    for await (const entry of dir.values()) {
      if (count >= MAX_TOTAL_FILES) {
        skipped++;
        continue;
      }
      if (entry.kind === "directory") {
        if (SKIP_DIRS.has(entry.name)) {
          skipped++;
          continue;
        }
        await walk(entry, prefix ? `${prefix}/${entry.name}` : entry.name);
      } else {
        const file = await entry.getFile();
        if (file.size > MAX_FILE_BYTES) {
          skipped++;
          continue;
        }
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
        const bytes = new Uint8Array(await file.arrayBuffer());
        files[rel] = { bytes, mode: rel.endsWith(".sh") ? 0o755 : 0o644 };
        count++;
      }
    }
  };

  await walk(handle, "");
  return { handle, name: handle.name, files, skipped };
}

export async function applyChangesToLocalDirectory(
  rootHandle: FsDirectoryHandle,
  changes: WorkspaceFileChange[]
): Promise<{ applied: number; deleted: number }> {
  if (rootHandle.queryPermission) {
    const state = await rootHandle.queryPermission({ mode: "readwrite" });
    if (state !== "granted" && rootHandle.requestPermission) {
      const next = await rootHandle.requestPermission({ mode: "readwrite" });
      if (next !== "granted") {
        throw new Error("Write permission to local folder was denied.");
      }
    }
  }

  let applied = 0;
  let deleted = 0;

  for (const change of changes) {
    const parts = change.path.split("/").filter(Boolean);
    if (parts.length === 0) continue;
    const fileName = parts[parts.length - 1];
    const dirs = parts.slice(0, -1);

    if (change.kind === "deleted") {
      try {
        let dir = rootHandle;
        for (const d of dirs) {
          dir = await dir.getDirectoryHandle(d, { create: false });
        }
        await dir.removeEntry(fileName);
        deleted++;
      } catch {
        // File already absent on disk
      }
    } else {
      let dir = rootHandle;
      for (const d of dirs) {
        dir = await dir.getDirectoryHandle(d, { create: true });
      }
      const fileHandle = await dir.getFileHandle(fileName, { create: true });
      const writable = await fileHandle.createWritable();
      await writable.write(change.afterText);
      await writable.close();
      applied++;
    }
  }

  return { applied, deleted };
}
