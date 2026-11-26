import type { ThreadRecord } from "../controlPlane/contracts";
import type { WorkspaceSnapshot } from "../types";

export interface SandboxCapsuleV1 {
  format: "wasmcode-capsule" | "kernelcode-capsule" | "t3box-capsule";
  version: 1;
  createdAt: number;
  repoName: string | null;
  themeId?: string;
  files: Record<string, string>;
  baseline: Record<string, string>;
  snapshots: WorkspaceSnapshot[];
  threads: ThreadRecord[];
}

export function createSandboxCapsule(params: {
  repoName: string | null;
  themeId?: string;
  files: Record<string, string>;
  baseline: Record<string, string>;
  snapshots: WorkspaceSnapshot[];
  threads: ThreadRecord[];
}): SandboxCapsuleV1 {
  return {
    format: "wasmcode-capsule",
    version: 1,
    createdAt: Date.now(),
    repoName: params.repoName,
    themeId: params.themeId,
    files: params.files,
    baseline: params.baseline,
    snapshots: params.snapshots.slice(-15),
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

export function parseSandboxCapsule(raw: string): SandboxCapsuleV1 {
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
  return {
    format: "wasmcode-capsule",
    version: 1,
    createdAt: typeof parsed.createdAt === "number" ? parsed.createdAt : Date.now(),
    repoName: typeof parsed.repoName === "string" ? parsed.repoName : null,
    themeId: typeof parsed.themeId === "string" ? parsed.themeId : undefined,
    files: parsed.files,
    baseline: parsed.baseline && typeof parsed.baseline === "object" ? parsed.baseline : parsed.files,
    snapshots: Array.isArray(parsed.snapshots) ? parsed.snapshots : [],
    threads: Array.isArray(parsed.threads) ? parsed.threads : [],
  };
}
