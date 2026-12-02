import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { AGENT_CLI_PACKAGES } from "../src/sandbox/agentInstall.ts";

const OUT_DIR = "/tmp/agent-bins";

async function sha256(filePath) {
  const hash = createHash("sha256");
  for await (const chunk of fs.createReadStream(filePath)) hash.update(chunk);
  return hash.digest("hex");
}

async function main() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "wasmcode-agents-"));
  fs.mkdirSync(OUT_DIR, { recursive: true });

  try {
    for (const pkg of Object.values(AGENT_CLI_PACKAGES)) {
      const archive = path.join(tempDir, `${pkg.id}.tgz`);
      const binary = path.join(OUT_DIR, pkg.id);
      console.log(`[prepare-agent-bins] Downloading ${pkg.label} ${pkg.version}...`);

      const response = await fetch(pkg.tarballUrl);
      if (!response.ok || !response.body) {
        throw new Error(`${pkg.label} download failed with HTTP ${response.status}`);
      }
      await pipeline(response.body, fs.createWriteStream(archive));

      const archiveBytes = fs.statSync(archive).size;
      if (archiveBytes !== pkg.tarballBytes) {
        throw new Error(`${pkg.label} tarball size mismatch: expected ${pkg.tarballBytes}, received ${archiveBytes}`);
      }

      const outputFd = fs.openSync(binary, "w");
      let result;
      try {
        result = spawnSync("tar", ["-xOzf", archive, pkg.member], {
          stdio: ["ignore", outputFd, "inherit"],
        });
      } finally {
        fs.closeSync(outputFd);
      }
      if (result.error) throw result.error;
      if (result.status !== 0) throw new Error(`${pkg.label} binary extraction failed`);

      const binaryBytes = fs.statSync(binary).size;
      const binaryHash = await sha256(binary);
      if (binaryBytes !== pkg.binaryBytes || binaryHash !== pkg.sha256) {
        throw new Error(`${pkg.label} binary did not match its pinned size and SHA-256`);
      }
      fs.chmodSync(binary, 0o755);
      console.log(`[prepare-agent-bins] Verified ${pkg.label} ${pkg.version}`);
    }
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error("[prepare-agent-bins]", error);
  process.exitCode = 1;
});
