import fs from "node:fs";
import path from "node:path";
import { createKernel, directBackend, nodeFs } from "unkernel/node";

const BINS_DIR = "/tmp/agent-bins";
const OUT_DIR = path.resolve("public/distros");
const BASE_DISTRO = path.join(OUT_DIR, "alpine-dev.erofs");
const AGENTS_EROFS = path.join(OUT_DIR, "agents.erofs");

async function main() {
  if (!fs.existsSync(path.join(BINS_DIR, "codex"))) {
    throw new Error("Missing /tmp/agent-bins/codex");
  }
  if (!fs.existsSync(path.join(BINS_DIR, "claude.zst")) && !fs.existsSync(path.join(BINS_DIR, "claude"))) {
    throw new Error("Missing /tmp/agent-bins/claude.zst");
  }

  console.log("[build-agents-image] Booting Alpine Dev builder VM...");
  const vm = await createKernel({
    distro: BASE_DISTRO,
    net: directBackend(),
    memoryMiB: 1536,
    mounts: {
      "/bins": nodeFs(BINS_DIR),
      "/out": nodeFs(OUT_DIR),
    },
  });

  const run = async (cmd, timeout = 300000) => {
    console.log(`[vm] $ ${cmd}`);
    const res = await vm.exec("/bin/sh", ["-c", cmd], { user: "root", timeout });
    if (res.stdout.trim()) console.log(res.stdout.trim());
    if (res.stderr.trim()) console.error(res.stderr.trim());
    if (res.exitCode !== 0) throw new Error(`Failed (exit ${res.exitCode}): ${cmd}`);
    return res;
  };

  try {
    await run("for i in $(seq 1 30); do ip route | grep -q default && break; sleep 0.2; done");
    await run("apk add --no-cache erofs-utils zstd");

    // Decompress claude.zst -> /bins/stage/bin/claude on host mount (uses zero guest tmpfs RAM!)
    await run(`
      mkdir -p /bins/stage/bin
      if [ ! -x /bins/stage/bin/claude ]; then
        zstd -dc /bins/claude.zst > /bins/stage/bin/claude
        chmod 755 /bins/stage/bin/claude
      fi
      if [ ! -x /bins/stage/bin/codex ]; then
        cp /bins/codex /bins/stage/bin/codex
        chmod 755 /bins/stage/bin/codex
      fi
      ls -lh /bins/stage/bin
    `);

    // Pack both real arm64-musl binaries into a read-only EROFS disk
    await run(`
      rm -f /out/agents.erofs
      mkfs.erofs -L kwagents /out/agents.erofs /bins/stage
      ls -lh /out/agents.erofs
    `);
  } finally {
    await vm.stop();
  }

  // Verify BOTH real binaries execute completely air-gapped from agents.erofs!
  console.log("[build-agents-image] Verifying air-gapped execution of real codex & claude...");
  const checkVm = await createKernel({
    distro: BASE_DISTRO,
    disks: [{ kind: "file", path: AGENTS_EROFS, readOnly: true }],
    memoryMiB: 1024,
  });

  try {
    const mountRes = await checkVm.exec(
      "/bin/sh",
      [
        "-c",
        "mkdir -p /opt/agents && mount -t erofs -o ro /dev/wdb /opt/agents && ls -lh /opt/agents/bin",
      ],
      { user: "root" }
    );
    console.log("[mount]", mountRes.exitCode, mountRes.stdout.trim(), mountRes.stderr.trim());
    if (mountRes.exitCode !== 0) throw new Error("Mount agents.erofs failed");

    const tCodex = Date.now();
    const codexVer = await checkVm.exec("/opt/agents/bin/codex", ["--version"], { timeout: 60000 });
    console.log(`[codex --version] (${Date.now() - tCodex}ms) exit=${codexVer.exitCode}:`, codexVer.stdout.trim(), codexVer.stderr.trim());

    const codexAppHelp = await checkVm.exec("/opt/agents/bin/codex", ["app-server", "--help"], { timeout: 60000 });
    console.log("[codex app-server --help]:\n" + codexAppHelp.stdout.trim().slice(0, 600));

    const tClaude = Date.now();
    const claudeVer = await checkVm.exec("/opt/agents/bin/claude", ["--version"], { timeout: 60000 });
    console.log(`[claude --version] (${Date.now() - tClaude}ms) exit=${claudeVer.exitCode}:`, claudeVer.stdout.trim(), claudeVer.stderr.trim());
  } finally {
    await checkVm.stop();
  }

  console.log("[build-agents-image] DONE!");
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
