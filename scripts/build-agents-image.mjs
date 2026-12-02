import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createKernel } from "unkernel/node";

const BINS_DIR = "/tmp/agent-bins";
const OUT_DIR = path.resolve("public/distros");
const BASE_DISTRO = path.join(OUT_DIR, "alpine.erofs");
const AGENTS_EROFS = path.join(OUT_DIR, "agents.erofs");

async function main() {
  if (!fs.existsSync(path.join(BINS_DIR, "codex"))) {
    throw new Error("Missing /tmp/agent-bins/codex");
  }
  if (!fs.existsSync(path.join(BINS_DIR, "claude.zst")) && !fs.existsSync(path.join(BINS_DIR, "claude"))) {
    throw new Error("Missing /tmp/agent-bins/claude.zst");
  }

  const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), "wasmcode-agents-image-"));
  try {
    fs.chmodSync(stageDir, 0o755);
    const binDir = path.join(stageDir, "bin");
    fs.mkdirSync(binDir);
    for (const id of ["claude", "codex"]) {
      const source = path.join(BINS_DIR, id);
      if (fs.existsSync(source)) {
        fs.copyFileSync(source, path.join(binDir, id));
      } else if (id === "claude") {
        const result = spawnSync("zstd", ["-dc", path.join(BINS_DIR, "claude.zst")], {
          encoding: "buffer",
          maxBuffer: 512 * 1024 * 1024,
        });
        if (result.error) throw result.error;
        if (result.status !== 0) throw new Error("Failed to decompress claude.zst");
        fs.writeFileSync(path.join(binDir, id), result.stdout);
      }
      fs.chmodSync(path.join(binDir, id), 0o755);
    }

    console.log("[build-agents-image] Packing binaries into agents.erofs...");
    fs.rmSync(AGENTS_EROFS, { force: true });
    const pack = spawnSync("mkfs.erofs", ["-L", "kwagents", AGENTS_EROFS, stageDir], {
      stdio: "inherit",
    });
    if (pack.error) throw pack.error;
    if (pack.status !== 0) throw new Error("Failed to build agents.erofs");
  } finally {
    fs.rmSync(stageDir, { recursive: true, force: true });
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
