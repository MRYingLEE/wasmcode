import type { ThreadRecord } from "../controlPlane/contracts";
import type {
  WorkspaceEntry,
  WorkspaceSnapshot,
  WorkspaceSnapshotEntry,
} from "../types";
import {
  assertSafeWorkspaceEntries,
  base64ToBytes,
  bytesToBase64,
  isUtf8TextBytes,
  normalizeSnapshotEntry,
} from "./workspaceArchive";

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: false });

export type CapsuleFileEntryV2 =
  | { encoding: "utf8" | "base64"; content: string; mode: number }
  | { encoding: "symlink"; target: string }
  | { encoding: "dir"; mode: number };

export type CapsuleFileValue = string | CapsuleFileEntryV2;

export interface CapsuleSnapshotV1 {
  id: string;
  label: string;
  createdAt: number;
  files: Record<string, CapsuleFileValue>;
}

export interface SandboxCapsuleV1 {
  format: "wasmcode-capsule" | "kernelcode-capsule" | "t3box-capsule";
  version: 1;
  createdAt: number;
  repoName: string | null;
  themeId?: string;
  files: Record<string, CapsuleFileValue>;
  baseline: Record<string, string>;
  snapshots: CapsuleSnapshotV1[];
  threads: ThreadRecord[];
}

export interface ParsedSandboxCapsule {
  format: "wasmcode-capsule";
  version: 1;
  createdAt: number;
  repoName: string | null;
  themeId?: string;
  files: Record<string, WorkspaceEntry>;
  baseline: Record<string, string>;
  snapshots: WorkspaceSnapshot[];
  threads: ThreadRecord[];
}

function encodeEntryForCapsule(
  relPath: string,
  entry: WorkspaceSnapshotEntry
): CapsuleFileEntryV2 {
  const norm = normalizeSnapshotEntry(relPath, entry);
  if (norm.kind === "symlink") {
    return { encoding: "symlink", target: norm.target };
  }
  if (norm.kind === "dir") {
    return { encoding: "dir", mode: norm.mode };
  }
  if (isUtf8TextBytes(norm.bytes)) {
    return {
      encoding: "utf8",
      content: textDecoder.decode(norm.bytes),
      mode: norm.mode,
    };
  }
  return {
    encoding: "base64",
    content: bytesToBase64(norm.bytes),
    mode: norm.mode,
  };
}

function decodeEntryFromCapsule(relPath: string, val: unknown): WorkspaceEntry {
  if (typeof val === "string") {
    return {
      kind: "file",
      bytes: textEncoder.encode(val),
      mode: relPath.endsWith(".sh") ? 0o755 : 0o644,
    };
  }
  if (val && typeof val === "object") {
    const obj = val as Record<string, unknown>;
    if (obj.encoding === "symlink" && typeof obj.target === "string") {
      return { kind: "symlink", target: obj.target };
    }
    if (obj.encoding === "dir") {
      const mode = typeof obj.mode === "number" && obj.mode > 0 ? obj.mode & 0o7777 : 0o755;
      return { kind: "dir", mode };
    }
    const mode = typeof obj.mode === "number" && obj.mode > 0 ? obj.mode & 0o7777 : 0o644;
    if (obj.encoding === "base64" && typeof obj.content === "string") {
      return { kind: "file", bytes: base64ToBytes(obj.content), mode };
    }
    if (obj.encoding === "utf8" && typeof obj.content === "string") {
      return { kind: "file", bytes: textEncoder.encode(obj.content), mode };
    }
  }
  throw new Error(`Invalid capsule file entry for "${relPath}".`);
}

function encodeFileMapForCapsule(
  files: Record<string, WorkspaceSnapshotEntry>
): Record<string, CapsuleFileEntryV2> {
  const out: Record<string, CapsuleFileEntryV2> = {};
  for (const [relPath, entry] of Object.entries(files)) {
    const clean = relPath.replace(/^\/+/, "").replace(/\/+$/, "");
    if (!clean || clean === ".git" || clean.startsWith(".git/")) continue;
    out[clean] = encodeEntryForCapsule(clean, entry);
  }
  return out;
}

function decodeFileMapFromCapsule(
  rawFiles: Record<string, unknown>
): Record<string, WorkspaceEntry> {
  const out: Record<string, WorkspaceEntry> = {};
  for (const [relPath, val] of Object.entries(rawFiles)) {
    const clean = relPath.replace(/^\/+/, "").replace(/\/+$/, "");
    if (!clean || clean === ".git" || clean.startsWith(".git/")) continue;
    out[clean] = decodeEntryFromCapsule(clean, val);
  }
  // A capsule is a file from outside the page. Refuse one that could write outside /workspace.
  assertSafeWorkspaceEntries(out);
  return out;
}

export function createSandboxCapsule(params: {
  repoName: string | null;
  themeId?: string;
  files: Record<string, WorkspaceSnapshotEntry>;
  baseline: Record<string, string>;
  snapshots: WorkspaceSnapshot[];
  resolveSnapshotEntries?: (snap: WorkspaceSnapshot) => Record<string, WorkspaceSnapshotEntry>;
  threads: ThreadRecord[];
}): SandboxCapsuleV1 {
  return {
    format: "wasmcode-capsule",
    version: 1,
    createdAt: Date.now(),
    repoName: params.repoName,
    themeId: params.themeId,
    files: encodeFileMapForCapsule(params.files),
    baseline: { ...params.baseline },
    snapshots: params.snapshots.slice(-15).map((snap) => {
      const resolved = params.resolveSnapshotEntries
        ? params.resolveSnapshotEntries(snap)
        : snap.files ?? {};
      return {
        id: snap.id,
        label: snap.label,
        createdAt: snap.createdAt,
        files: encodeFileMapForCapsule(resolved),
      };
    }),
    threads: params.threads.map((t) => ({
      ...t,
      status: "idle",
      externalSessionId: undefined,
      messages: t.messages.map((m) => ({ ...m, isStreaming: false })),
    })),
  };
}

export function downloadSandboxCapsule(capsule: SandboxCapsuleV1): string {
  const filename = `${(capsule.repoName || "wasmcode-sandbox").replace(/[^a-z0-9._-]+/gi, "-")}.wbox.json`;
  const json = JSON.stringify(capsule, null, 2);
  const blob = new Blob([json], { type: "application/json;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
  return filename;
}

export function parseSandboxCapsule(raw: string): ParsedSandboxCapsule {
  const parsed = JSON.parse(raw) as Partial<SandboxCapsuleV1>;
  if (
    !parsed ||
    (parsed.format !== "wasmcode-capsule" &&
      parsed.format !== "kernelcode-capsule" &&
      parsed.format !== "t3box-capsule") ||
    parsed.version !== 1 ||
    typeof parsed.files !== "object" ||
    !parsed.files
  ) {
    throw new Error("Invalid .wbox.json capsule format.");
  }

  const files = decodeFileMapFromCapsule(parsed.files as Record<string, unknown>);

  let baseline: Record<string, string> = {};
  if (parsed.baseline && typeof parsed.baseline === "object") {
    for (const [k, v] of Object.entries(parsed.baseline)) {
      if (typeof v === "string") baseline[k] = v;
    }
  } else {
    for (const [k, entry] of Object.entries(files)) {
      if (entry.kind !== "symlink" && entry.kind !== "dir" && !entry.bytes.includes(0)) {
        baseline[k] = textDecoder.decode(entry.bytes);
      }
    }
  }

  const snapshots: WorkspaceSnapshot[] = Array.isArray(parsed.snapshots)
    ? parsed.snapshots
        .filter((s) => s && typeof s === "object" && typeof s.files === "object" && s.files)
        .map((s) => ({
          id: typeof s.id === "string" ? s.id : `snap_${Date.now()}`,
          label: typeof s.label === "string" ? s.label : "Imported snapshot",
          createdAt: typeof s.createdAt === "number" ? s.createdAt : Date.now(),
          files: decodeFileMapFromCapsule(s.files as Record<string, unknown>),
        }))
    : [];

  return {
    format: "wasmcode-capsule",
    version: 1,
    createdAt: typeof parsed.createdAt === "number" ? parsed.createdAt : Date.now(),
    repoName: typeof parsed.repoName === "string" ? parsed.repoName : null,
    themeId: typeof parsed.themeId === "string" ? parsed.themeId : undefined,
    files,
    baseline,
    snapshots,
    threads: Array.isArray(parsed.threads) ? parsed.threads : [],
  };
}
