import type {
  WorkspaceEntry,
  WorkspaceSnapshot,
  WorkspaceSnapshotEntry,
} from "../types";

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: false });
const strictUtf8Decoder = new TextDecoder("utf-8", { fatal: true });

/**
 * Cryptographic SHA-256 content hash via WebCrypto (`crypto.subtle.digest`).
 * Collision-resistant and hardware-accelerated (~1 GiB/s) in browsers and Node 20+.
 */
export async function hashBytes(bytes: Uint8Array): Promise<string> {
  if (!globalThis.crypto?.subtle) {
    throw new Error("WebCrypto SHA-256 (crypto.subtle) is unavailable in this environment.");
  }
  let buf: BufferSource;
  if (
    bytes.buffer instanceof ArrayBuffer &&
    bytes.byteOffset === 0 &&
    bytes.byteLength === bytes.buffer.byteLength
  ) {
    buf = bytes.buffer;
  } else {
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    buf = copy.buffer;
  }
  const digest = await globalThis.crypto.subtle.digest("SHA-256", buf);
  const view = new Uint8Array(digest);
  let hex = "";
  for (let i = 0; i < view.length; i++) {
    hex += view[i].toString(16).padStart(2, "0");
  }
  return `sha256:${hex}`;
}

/**
 * Internal staging/backup directories & markers created inside `/workspace` during atomic
 * same-filesystem restores. Excluded from manifests, snapshots, diffs, and file trees.
 */
export function isInternalWorkspaceEntry(name: string): boolean {
  return name.startsWith(".wc-stage-") || name.startsWith(".wc-bak-");
}

export interface AtomicRestoreScriptOptions {
  token: string;
  preserveGit: boolean;
  hasEntries: boolean;
  /** Test-only fault injection hooks (unused in production) */
  faultInject?: {
    failAfterSwapItems?: number;
    failAfterBackupItems?: number;
    sleepDuringSwapSec?: number;
    markerFileWhenSwapping?: string;
  };
}

/**
 * Build a POSIX `/bin/sh` script that restores a tar stream into `/workspace` using
 * same-filesystem staging and O(1) `mv` renames on `kw9p:fs1` (zero `/tmp` tmpfs RAM usage).
 *
 * Crash/timeout safety:
 * - No blind `EXIT` trap deleting `$BAK`; if the shell is killed or times out mid-swap,
 *   the host runs `buildRestoreRecoveryScript(token, preserveGit)` using the sibling
 *   `.wc-bak-<token>.done` and `.wc-stage-<token>.done` phase markers to roll back or finish cleanly.
 */
export function buildAtomicRestoreScript(opts: AtomicRestoreScriptOptions): string {
  const { token, preserveGit, hasEntries, faultInject } = opts;
  const skipCase = preserveGit ? ".wc-stage-*|.wc-bak-*|.git" : ".wc-stage-*|.wc-bak-*";

  const backupFault =
    typeof faultInject?.failAfterBackupItems === "number"
      ? `if [ "$_bak_moved" -ge ${faultInject.failAfterBackupItems} ]; then rollback; exit 1; fi`
      : "";

  const swapFaultParts: string[] = [];
  if (faultInject?.markerFileWhenSwapping) {
    swapFaultParts.push(
      `if [ "$_swap_moved" -eq 1 ]; then : > "${faultInject.markerFileWhenSwapping}"; fi`
    );
  }
  if (typeof faultInject?.sleepDuringSwapSec === "number" && faultInject.sleepDuringSwapSec > 0) {
    swapFaultParts.push(
      `if [ "$_swap_moved" -eq 1 ]; then sleep ${faultInject.sleepDuringSwapSec}; fi`
    );
  }
  if (typeof faultInject?.failAfterSwapItems === "number") {
    swapFaultParts.push(
      `if [ "$_swap_moved" -ge ${faultInject.failAfterSwapItems} ]; then rollback; exit 1; fi`
    );
  }
  const swapFault = swapFaultParts.join("\n  ");

  return `
set -eu
STAGE="/workspace/.wc-stage-${token}"
BAK="/workspace/.wc-bak-${token}"
BAK_DONE="/workspace/.wc-bak-${token}.done"
COMMIT_DONE="/workspace/.wc-stage-${token}.done"
PID_FILE="/workspace/.wc-stage-${token}.pid"
mkdir -p "$STAGE" "$BAK"
echo "$$" > "$PID_FILE"
umask 0000

# Phase 1: Extract tar onto same filesystem (/workspace) before touching any live file
if ! ( ${hasEntries ? 'tar -xpf - -C "$STAGE"' : "true"} ); then
  rm -rf "$STAGE" "$BAK" "$BAK_DONE" "$COMMIT_DONE" "$PID_FILE" 2>/dev/null || true
  exit 1
fi

rollback() {
  if [ -f "$BAK_DONE" ]; then
    for item in /workspace/* /workspace/.[!.]* /workspace/..?*; do
      [ -e "$item" ] || [ -L "$item" ] || continue
      base=\${item##*/}
      case "$base" in
        ${skipCase}) continue ;;
      esac
      rm -rf "$item" 2>/dev/null || true
    done
  fi
  for item in "$BAK"/* "$BAK"/.[!.]* "$BAK"/..?*; do
    [ -e "$item" ] || [ -L "$item" ] || continue
    base=\${item##*/}
    mv "$item" "/workspace/$base" 2>/dev/null || true
  done
  rm -rf "$STAGE" "$BAK" "$BAK_DONE" "$COMMIT_DONE" "$PID_FILE" 2>/dev/null || true
}

# Phase 2: Move current /workspace entries into $BAK via O(1) rename (every mv checked)
_bak_moved=0
for item in /workspace/* /workspace/.[!.]* /workspace/..?*; do
  [ -e "$item" ] || [ -L "$item" ] || continue
  base=\${item##*/}
  case "$base" in
    ${skipCase}) continue ;;
  esac
  ${backupFault}
  if ! mv "$item" "$BAK/$base"; then
    rollback
    exit 1
  fi
  _bak_moved=$((_bak_moved + 1))
done
: > "$BAK_DONE"

# Phase 3: Move staged entries into /workspace via O(1) rename (every mv checked)
_swap_moved=0
for item in "$STAGE"/* "$STAGE"/.[!.]* "$STAGE"/..?*; do
  [ -e "$item" ] || [ -L "$item" ] || continue
  base=\${item##*/}
  ${swapFault}
  if ! mv "$item" "/workspace/$base"; then
    rollback
    exit 1
  fi
  _swap_moved=$((_swap_moved + 1))
done

# Phase 4: Commit marker first, then delete backup & staging dirs
: > "$COMMIT_DONE"
rm -rf "$BAK" "$BAK_DONE"
rm -rf "$STAGE" "$COMMIT_DONE" "$PID_FILE"
`;
}

/**
 * Idempotent host-triggered recovery script for an interrupted/killed/timed-out atomic restore.
 * Stops any still-running restore shell/children first using `.wc-stage-<token>.pid`, then
 * leaves `/workspace` byte-identical to before the failed restore (or finishes cleanup if
 * commit already completed) and removes all `.wc-stage-<token>*` / `.wc-bak-<token>*` artifacts.
 */
export function buildRestoreRecoveryScript(token: string, preserveGit: boolean): string {
  const skipCase = preserveGit ? ".wc-stage-*|.wc-bak-*|.git" : ".wc-stage-*|.wc-bak-*";
  return `
STAGE="/workspace/.wc-stage-${token}"
BAK="/workspace/.wc-bak-${token}"
BAK_DONE="/workspace/.wc-bak-${token}.done"
COMMIT_DONE="/workspace/.wc-stage-${token}.done"
PID_FILE="/workspace/.wc-stage-${token}.pid"

# Ensure any surviving restore shell or child process is terminated before touching /workspace
if [ -f "$PID_FILE" ]; then
  _rpid=$(cat "$PID_FILE" 2>/dev/null || true)
  if [ -n "$_rpid" ] && [ "$_rpid" != "$$" ]; then
    kill -9 "-$_rpid" "$_rpid" 2>/dev/null || true
    _wait=0
    while [ -d "/proc/$_rpid" ] && [ "$_wait" -lt 20 ]; do
      sleep 0.05
      _wait=$((_wait + 1))
    done
  fi
fi

if [ -f "$COMMIT_DONE" ]; then
  rm -rf "$BAK" "$BAK_DONE" "$STAGE" "$COMMIT_DONE" "$PID_FILE" 2>/dev/null || true
  exit 0
fi

if [ -f "$BAK_DONE" ]; then
  for item in /workspace/* /workspace/.[!.]* /workspace/..?*; do
    [ -e "$item" ] || [ -L "$item" ] || continue
    base=\${item##*/}
    case "$base" in
      ${skipCase}) continue ;;
    esac
    rm -rf "$item" 2>/dev/null || true
  done
fi

if [ -d "$BAK" ]; then
  for item in "$BAK"/* "$BAK"/.[!.]* "$BAK"/..?*; do
    [ -e "$item" ] || [ -L "$item" ] || continue
    base=\${item##*/}
    mv "$item" "/workspace/$base" 2>/dev/null || true
  done
fi

rm -rf "$STAGE" "$BAK" "$BAK_DONE" "$COMMIT_DONE" "$PID_FILE" 2>/dev/null || true
`;
}

export function countSnapshotEntries(snap: WorkspaceSnapshot): number {
  if (snap.manifest) return Object.keys(snap.manifest).length;
  if (snap.files) return Object.keys(snap.files).length;
  return 0;
}

/**
 * Reasons a workspace path must not reach the guest's `tar`. An archive can come
 * from a file the user imported, so its paths are untrusted: a `..` segment or an
 * entry placed under a symlink could write outside /workspace.
 */
export function unsafeWorkspacePathReason(relPath: string): string | null {
  if (relPath.includes("\0")) return "contains a NUL byte";
  for (const segment of relPath.split("/")) {
    if (segment === "") return "has an empty path segment";
    if (segment === "." || segment === "..") return `has a "${segment}" path segment`;
  }
  return null;
}

/**
 * Throw if any entry could escape /workspace when unpacked. Paths must already
 * have their leading and trailing slashes removed.
 */
export function assertSafeWorkspaceEntries(entries: Record<string, WorkspaceEntry>): void {
  const symlinks = new Set<string>();
  for (const [relPath, entry] of Object.entries(entries)) {
    const reason = unsafeWorkspacePathReason(relPath);
    if (reason) throw new Error(`Unsafe workspace path ${JSON.stringify(relPath)}: it ${reason}.`);
    if (entry.kind === "symlink") {
      if (entry.target === "" || entry.target.includes("\0")) {
        throw new Error(`Unsafe symlink target for ${JSON.stringify(relPath)}.`);
      }
      symlinks.add(relPath);
    }
  }
  if (symlinks.size === 0) return;
  for (const relPath of Object.keys(entries)) {
    const parts = relPath.split("/");
    for (let i = 1; i < parts.length; i++) {
      const parent = parts.slice(0, i).join("/");
      if (symlinks.has(parent)) {
        throw new Error(
          `Unsafe workspace path ${JSON.stringify(relPath)}: its parent ${JSON.stringify(parent)} is a symlink.`
        );
      }
    }
  }
}

export function normalizeSnapshotEntry(
  relPath: string,
  entry: WorkspaceSnapshotEntry
): WorkspaceEntry {
  if (typeof entry === "string") {
    return {
      kind: "file",
      bytes: textEncoder.encode(entry),
      mode: relPath.endsWith(".sh") ? 0o755 : 0o644,
    };
  }
  if (entry.kind === "symlink") {
    return { kind: "symlink", target: entry.target };
  }
  if (entry.kind === "dir") {
    const mode = typeof entry.mode === "number" && entry.mode > 0 ? entry.mode & 0o7777 : 0o755;
    return { kind: "dir", mode };
  }
  const bytes =
    entry.bytes instanceof Uint8Array ? new Uint8Array(entry.bytes) : new Uint8Array(entry.bytes);
  const mode = typeof entry.mode === "number" && entry.mode > 0 ? entry.mode & 0o7777 : 0o644;
  return { kind: "file", bytes, mode };
}

export function normalizeSnapshotMap(
  files: Record<string, WorkspaceSnapshotEntry>
): Record<string, WorkspaceEntry> {
  const out: Record<string, WorkspaceEntry> = {};
  for (const [rawPath, entry] of Object.entries(files)) {
    const clean = rawPath.replace(/^\/+/, "").replace(/\/+$/, "");
    if (!clean || clean === ".git" || clean.startsWith(".git/")) continue;
    const top = clean.split("/")[0];
    if (isInternalWorkspaceEntry(top)) continue;
    out[clean] = normalizeSnapshotEntry(clean, entry);
  }
  return out;
}

export function isUtf8TextBytes(bytes: Uint8Array): boolean {
  if (bytes.includes(0)) return false;
  try {
    strictUtf8Decoder.decode(bytes);
    return true;
  } catch {
    return false;
  }
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const sub = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    let part = "";
    for (let j = 0; j < sub.length; j++) {
      part += String.fromCharCode(sub[j]);
    }
    binary += part;
  }
  return btoa(binary);
}

export function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export function extractTextFiles(
  entries: Record<string, WorkspaceEntry>
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [relPath, entry] of Object.entries(entries)) {
    if (entry.kind === "symlink" || entry.kind === "dir") continue;
    if (entry.bytes.includes(0)) continue;
    out[relPath] = textDecoder.decode(entry.bytes);
  }
  return out;
}

function writeAscii(target: Uint8Array, offset: number, maxLen: number, str: string): void {
  const encoded = textEncoder.encode(str);
  const len = Math.min(encoded.length, maxLen);
  target.set(encoded.subarray(0, len), offset);
}

function writeOctal(target: Uint8Array, offset: number, fieldLen: number, value: number): void {
  const octal = Math.max(0, Math.floor(value)).toString(8);
  const padded = octal.padStart(fieldLen - 1, "0").slice(-(fieldLen - 1));
  writeAscii(target, offset, fieldLen - 1, padded);
  target[offset + fieldLen - 1] = 0;
}

function finalizeTarHeader(header: Uint8Array): Uint8Array {
  header.fill(0x20, 148, 156);
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += header[i];
  const chk = sum.toString(8).padStart(6, "0");
  writeAscii(header, 148, 6, chk);
  header[154] = 0;
  header[155] = 0x20;
  return header;
}

function pushPaddedData(chunks: Uint8Array[], data: Uint8Array): void {
  if (data.byteLength === 0) return;
  chunks.push(data);
  const rem = data.byteLength % 512;
  if (rem !== 0) {
    chunks.push(new Uint8Array(512 - rem));
  }
}

function emitGnuLongRecord(
  chunks: Uint8Array[],
  typeflag: "L" | "K",
  fullText: string,
  mtimeSec: number
): void {
  const encoded = textEncoder.encode(fullText);
  const payload = new Uint8Array(encoded.length + 1);
  payload.set(encoded, 0);
  payload[encoded.length] = 0;

  const hdr = new Uint8Array(512);
  writeAscii(hdr, 0, 100, "././@LongLink");
  writeOctal(hdr, 100, 8, 0o644);
  writeOctal(hdr, 108, 8, 0);
  writeOctal(hdr, 116, 8, 0);
  writeOctal(hdr, 124, 12, payload.byteLength);
  writeOctal(hdr, 136, 12, mtimeSec);
  hdr[156] = typeflag.charCodeAt(0);
  writeAscii(hdr, 257, 6, "ustar ");
  hdr[263] = 0x20;
  hdr[264] = 0;
  finalizeTarHeader(hdr);

  chunks.push(hdr);
  pushPaddedData(chunks, payload);
}

function emitTarEntry(
  chunks: Uint8Array[],
  params: {
    path: string;
    mode: number;
    size: number;
    typeflag: "0" | "2" | "5";
    linkname?: string;
    mtimeSec: number;
  }
): void {
  const cleanPath = params.path.replace(/^\/+/, "");
  const pathBytes = textEncoder.encode(cleanPath);
  if (pathBytes.length > 100) {
    emitGnuLongRecord(chunks, "L", cleanPath, params.mtimeSec);
  }

  const linkname = params.linkname ?? "";
  const linkBytes = textEncoder.encode(linkname);
  if (params.typeflag === "2" && linkBytes.length > 100) {
    emitGnuLongRecord(chunks, "K", linkname, params.mtimeSec);
  }

  const hdr = new Uint8Array(512);
  writeAscii(hdr, 0, 100, cleanPath);
  writeOctal(hdr, 100, 8, params.mode & 0o7777);
  writeOctal(hdr, 108, 8, 1000);
  writeOctal(hdr, 116, 8, 1000);
  writeOctal(hdr, 124, 12, params.size);
  writeOctal(hdr, 136, 12, params.mtimeSec);
  hdr[156] = params.typeflag.charCodeAt(0);
  if (params.typeflag === "2") {
    writeAscii(hdr, 157, 100, linkname);
  }
  writeAscii(hdr, 257, 6, "ustar");
  hdr[262] = 0;
  writeAscii(hdr, 263, 2, "00");
  writeAscii(hdr, 265, 32, "user");
  writeAscii(hdr, 297, 32, "user");

  finalizeTarHeader(hdr);
  chunks.push(hdr);
}

/**
 * Build a POSIX ustar (+ GNU LongLink for >100-byte paths/targets) tar archive
 * containing regular files (binary-safe + exact modes), symlinks, and empty directories.
 */
export function buildUstarArchive(entries: Record<string, WorkspaceEntry>): Uint8Array {
  const nowSec = Math.floor(Date.now() / 1000);
  const chunks: Uint8Array[] = [];
  const emittedDirs = new Set<string>();

  const ensureParentDirs = (relPath: string) => {
    const parts = relPath.split("/");
    for (let i = 1; i < parts.length; i++) {
      const dirKey = parts.slice(0, i).join("/");
      if (!emittedDirs.has(dirKey)) {
        emittedDirs.add(dirKey);
        const explicitDir = cleaned[dirKey];
        const dirMode =
          explicitDir && explicitDir.kind === "dir" ? explicitDir.mode & 0o7777 || 0o755 : 0o755;
        emitTarEntry(chunks, {
          path: `${dirKey}/`,
          mode: dirMode,
          size: 0,
          typeflag: "5",
          mtimeSec: nowSec,
        });
      }
    }
  };

  const cleaned: Record<string, WorkspaceEntry> = {};
  for (const [rawPath, entry] of Object.entries(entries)) {
    const relPath = rawPath.replace(/^\/+/, "").replace(/\/+$/, "");
    if (relPath) cleaned[relPath] = entry;
  }
  assertSafeWorkspaceEntries(cleaned);

  const sortedPaths = Object.keys(cleaned).sort();

  for (const relPath of sortedPaths) {
    const entry = cleaned[relPath];
    ensureParentDirs(relPath);

    if (entry.kind === "dir") {
      if (!emittedDirs.has(relPath)) {
        emittedDirs.add(relPath);
        emitTarEntry(chunks, {
          path: `${relPath}/`,
          mode: entry.mode & 0o7777 || 0o755,
          size: 0,
          typeflag: "5",
          mtimeSec: nowSec,
        });
      }
      continue;
    }

    if (entry.kind === "symlink") {
      emitTarEntry(chunks, {
        path: relPath,
        mode: 0o777,
        size: 0,
        typeflag: "2",
        linkname: entry.target,
        mtimeSec: nowSec,
      });
      continue;
    }

    const bytes = entry.bytes instanceof Uint8Array ? entry.bytes : new Uint8Array(entry.bytes);
    const mode = entry.mode & 0o7777 || 0o644;

    emitTarEntry(chunks, {
      path: relPath,
      mode,
      size: bytes.byteLength,
      typeflag: "0",
      mtimeSec: nowSec,
    });
    pushPaddedData(chunks, bytes);
  }

  chunks.push(new Uint8Array(1024));

  let total = 0;
  for (const c of chunks) total += c.byteLength;
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}
