/**
 * Installing the vendor agent CLIs into the guest at the user's request.
 *
 * WASMCode never hosts these binaries. The browser downloads the vendor's own
 * npm tarball from registry.npmjs.org and pipes it into `tar` in the guest over
 * stdin, so the guest needs no network. Versions are pinned to ones tested in
 * the VM, and the unpacked binary is checked against a pinned SHA-256.
 */

export type AgentCliId = "claude" | "codex";

export interface AgentCliPackage {
  id: AgentCliId;
  label: string;
  vendor: string;
  /** The npm package the tarball belongs to (shown to the user). */
  npmPackage: string;
  version: string;
  tarballUrl: string;
  tarballBytes: number;
  /** Path of the binary inside the tarball. */
  member: string;
  binaryBytes: number;
  /** SHA-256 of the unpacked binary. */
  sha256: string;
  license: string;
  licenseUrl: string;
}

/**
 * Both tarballs were checked against the registry's `dist.integrity` (sha512)
 * before the binary hashes below were recorded. Bump a version only together
 * with its sizes and hash, and rerun `npm run test:vm`.
 */
export const AGENT_CLI_PACKAGES: Record<AgentCliId, AgentCliPackage> = {
  claude: {
    id: "claude",
    label: "Claude Code",
    vendor: "Anthropic",
    npmPackage: "@anthropic-ai/claude-code-linux-arm64-musl",
    version: "2.1.332",
    tarballUrl:
      "https://registry.npmjs.org/@anthropic-ai/claude-code-linux-arm64-musl/-/claude-code-linux-arm64-musl-2.1.332.tgz",
    tarballBytes: 175579523,
    member: "package/claude",
    binaryBytes: 373170864,
    sha256: "122dd3751257a9e769d8c08b19d16e45f3e86c43a09e18d7182fc01c81143246",
    license: "Proprietary (Anthropic legal agreements)",
    licenseUrl: "https://code.claude.com/docs/en/legal-and-compliance",
  },
  codex: {
    id: "codex",
    label: "Codex CLI",
    vendor: "OpenAI",
    npmPackage: "@openai/codex (linux-arm64)",
    version: "0.172.0",
    tarballUrl: "https://registry.npmjs.org/@openai/codex/-/codex-0.172.0-linux-arm64.tgz",
    tarballBytes: 178904250,
    member: "package/vendor/aarch64-unknown-linux-musl/bin/codex",
    binaryBytes: 314123416,
    sha256: "28c24ad7fb3bf29c95cd66a12e72d2219f06170efefae8b02002ceb50e2866b9",
    license: "Apache-2.0",
    licenseUrl: "https://github.com/openai/codex/blob/main/LICENSE",
  },
};

export const AGENT_CLI_IDS: readonly AgentCliId[] = ["claude", "codex"];

/** On the persistent data disk, outside the per-distro overlay. */
export const AGENT_INSTALL_ROOT = "/data/wc-agents";

/** Where each CLI comes from: the optional agents.erofs image, an npm install, or nowhere. */
export type AgentCliSource = "image" | "npm" | "none";

export interface AgentCliAvailability {
  source: AgentCliSource;
  /** Installed version ("unknown" if its marker is missing), "image" for an image-provided binary, or null when absent. */
  claude: string | null;
  codex: string | null;
}

export const NO_AGENT_CLIS: AgentCliAvailability = { source: "none", claude: null, codex: null };

export type AgentInstallPhase = "download" | "verify" | "done";

export interface AgentInstallProgress {
  phase: AgentInstallPhase;
  loaded: number;
  total: number;
}

export type AgentInstallErrorCode =
  | "no-data-disk"
  | "no-space"
  | "checksum"
  | "image-mounted"
  | "download"
  | "busy"
  | "failed";

export class AgentInstallError extends Error {
  public readonly code: AgentInstallErrorCode;

  constructor(code: AgentInstallErrorCode, message: string) {
    super(message);
    this.name = "AgentInstallError";
    this.code = code;
  }
}

const GUEST_ERROR_MESSAGES: Record<string, { code: AgentInstallErrorCode; message: string }> = {
  "no-data-disk": {
    code: "no-data-disk",
    message:
      "The persistent Linux disk is off, so there is nowhere to keep the binary. Turn on \"Persistent Linux disk\" in Settings, reboot the VM, and install again.",
  },
  "no-space": {
    code: "no-space",
    message: "The persistent Linux disk does not have enough free space for this binary.",
  },
  checksum: {
    code: "checksum",
    message:
      "The downloaded binary did not match its pinned SHA-256, so it was discarded. Nothing was installed.",
  },
  "image-mounted": {
    code: "image-mounted",
    message: "The agents image is mounted at /opt/agents, so its binaries are already in use.",
  },
};

/** Map a failed install script's stderr to a typed error. */
export function agentInstallErrorFromStderr(stderr: string, exitCode: number | null): AgentInstallError {
  const match = /WC_ERR:([a-z-]+)/.exec(stderr);
  const known = match ? GUEST_ERROR_MESSAGES[match[1]] : undefined;
  if (known) return new AgentInstallError(known.code, known.message);
  const detail = stderr.trim().split("\n").slice(-3).join(" ").slice(0, 300);
  return new AgentInstallError(
    "failed",
    `Install failed in the VM (exit ${exitCode ?? "signal"})${detail ? `: ${detail}` : "."}`
  );
}

function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * The guest half of an install. It reads the gzipped npm tarball on stdin,
 * unpacks only the binary into a temporary directory on the same file system,
 * checks its SHA-256, and renames it into place, so a failed or interrupted
 * install never leaves a partial binary on the PATH.
 */
export function buildAgentInstallScript(pkg: AgentCliPackage): string {
  const neededKb = Math.ceil(pkg.binaryBytes / 1024) + 16 * 1024;
  const tmp = `${AGENT_INSTALL_ROOT}/.tmp-${pkg.id}`;
  return `set -eu
root=${shQuote(AGENT_INSTALL_ROOT)}
tmp=${shQuote(tmp)}
member=${shQuote(pkg.member)}
if grep -q ' /opt/agents ' /proc/mounts; then echo "WC_ERR:image-mounted" >&2; exit 22; fi
if ! grep -q ' /data ' /proc/mounts; then echo "WC_ERR:no-data-disk" >&2; exit 20; fi
rm -rf "$tmp"
freekb=$(df -Pk /data | awk 'NR==2 {print $4}')
if [ "\${freekb:-0}" -lt ${neededKb} ]; then echo "WC_ERR:no-space" >&2; exit 23; fi
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp" "$root/bin"
tar -xzf - -C "$tmp" "$member"
if ! echo ${shQuote(`${pkg.sha256}  ${tmp}/${pkg.member}`)} | sha256sum -c - >/dev/null 2>&1; then
  echo "WC_ERR:checksum" >&2
  exit 21
fi
chmod 755 "$tmp/$member"
mv -f "$tmp/$member" "$root/bin/${pkg.id}"
printf '%s\\n' ${shQuote(pkg.version)} > "$root/${pkg.id}.version"
sync
echo WC_INSTALLED
`;
}

export function buildAgentRemoveScript(id: AgentCliId): string {
  return `rm -f ${shQuote(`${AGENT_INSTALL_ROOT}/bin/${id}`)} ${shQuote(`${AGENT_INSTALL_ROOT}/${id}.version`)}
rm -rf ${shQuote(`${AGENT_INSTALL_ROOT}/.tmp-${id}`)}
sync
`;
}

/**
 * Point /opt/agents at whichever source is present and report what is usable.
 * A mounted agents.erofs image wins; otherwise /opt/agents becomes a symlink to
 * the npm-installed binaries. Every driver and wrapper uses /opt/agents/bin.
 */
export function buildAgentDetectScript(): string {
  return `src=none
if grep -q ' /opt/agents ' /proc/mounts; then
  src=image
elif [ -d ${AGENT_INSTALL_ROOT}/bin ]; then
  if [ ! -L /opt/agents ]; then rmdir /opt/agents 2>/dev/null || true; fi
  if [ -L /opt/agents ] || [ ! -e /opt/agents ]; then
    mkdir -p /opt
    ln -sfn ${AGENT_INSTALL_ROOT} /opt/agents
    src=npm
  fi
fi
echo "WC_AGENT_SOURCE=$src"
for a in claude codex; do
  if [ -x "/opt/agents/bin/$a" ]; then
    v=image
    if [ "$src" = npm ]; then
      v=unknown
      if [ -s "/opt/agents/$a.version" ]; then v=$(head -n 1 "/opt/agents/$a.version"); fi
    fi
    echo "WC_AGENT_$a=$v"
  fi
done
true
`;
}

export function parseAgentAvailability(stdout: string): AgentCliAvailability {
  const out: AgentCliAvailability = { source: "none", claude: null, codex: null };
  for (const raw of stdout.split("\n")) {
    const line = raw.trim();
    const eq = line.indexOf("=");
    if (eq < 0) continue;
    const key = line.slice(0, eq);
    const value = line.slice(eq + 1).trim();
    if (key === "WC_AGENT_SOURCE" && (value === "image" || value === "npm")) out.source = value;
    else if (key === "WC_AGENT_claude" && value) out.claude = value;
    else if (key === "WC_AGENT_codex" && value) out.codex = value;
  }
  if (!out.claude && !out.codex) out.source = "none";
  return out;
}

/** A pass-through stream that reports how many bytes went by. */
export function countingStream(onBytes: (loaded: number) => void): TransformStream<Uint8Array, Uint8Array> {
  let loaded = 0;
  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      loaded += chunk.byteLength;
      onBytes(loaded);
      controller.enqueue(chunk);
    },
  });
}

export function formatMegabytes(bytes: number): string {
  return `${Math.round(bytes / 1_000_000)} MB`;
}
