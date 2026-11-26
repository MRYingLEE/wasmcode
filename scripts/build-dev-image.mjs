import fs from "node:fs";
import path from "node:path";
import { createKernel, directBackend, nodeFs, readDistroHeader } from "unkernel/node";

const OUT_DIR = path.resolve("public/distros");
const BASE_DISTRO = path.join(OUT_DIR, "alpine.erofs");
const DEV_DISTRO = path.join(OUT_DIR, "alpine-dev.erofs");

const PACKAGES = [
  "python3",
  "py3-pip",
  "nodejs",
  "npm",
  "git",
  "ripgrep",
  "bash",
  "jq",
  "sqlite",
  "curl",
  "diffutils",
  "patch",
  "gcc",
  "g++",
  "make",
  "musl-dev",
  "strace",
];

function stampDistroHeader(filePath, distroName, imageId, prefetchBytes) {
  const fd = fs.openSync(filePath, "r+");
  try {
    const stat = fs.fstatSync(fd);
    const size = stat.size;
    const header = Buffer.alloc(136, 0);
    header.write("KWDISTRO", 0, "ascii");
    header.writeUInt32LE(1, 8);
    header.writeUInt32LE(136, 12);
    header.writeBigUInt64LE(BigInt(size), 16);
    header.writeBigUInt64LE(BigInt(Math.min(prefetchBytes, size)), 24);
    header.write(distroName.slice(0, 31), 32, "utf8");
    header.write(imageId.slice(0, 63), 64, "utf8");
    header.writeBigUInt64LE(0n, 128);
    fs.writeSync(fd, header, 0, 136, 0);
  } finally {
    fs.closeSync(fd);
  }
}

async function main() {
  if (!fs.existsSync(BASE_DISTRO)) {
    throw new Error(`Base distro not found at ${BASE_DISTRO}`);
  }

  console.log("[build-dev-image] Booting Alpine builder VM with host networking...");
  const vm = await createKernel({
    distro: BASE_DISTRO,
    net: directBackend(),
    memoryMiB: 2048,
    mounts: {
      "/out": nodeFs(OUT_DIR),
    },
  });

  const run = async (cmd, timeout = 300000) => {
    console.log(`[vm] $ ${cmd}`);
    const res = await vm.exec("/bin/sh", ["-c", cmd], { user: "root", timeout });
    if (res.stdout.trim()) console.log(res.stdout.trim());
    if (res.stderr.trim()) console.error(res.stderr.trim());
    if (res.exitCode !== 0) {
      throw new Error(`Command failed (exit ${res.exitCode}): ${cmd}`);
    }
    return res;
  };

  try {
    // Wait for DHCP/networking to come up
    await run("for i in $(seq 1 30); do ip route | grep -q default && break; sleep 0.2; done; cat /etc/apk/repositories");

    // Ensure community repository is enabled alongside main
    await run(`
      MAIN_LINE="$(head -n 1 /etc/apk/repositories)"
      COMM_LINE="$(printf '%s' "$MAIN_LINE" | sed 's|/main|/community|')"
      grep -qxF "$COMM_LINE" /etc/apk/repositories || echo "$COMM_LINE" >> /etc/apk/repositories
      cat /etc/apk/repositories
    `);

    // Install erofs-utils in the builder overlay
    await run("apk update && apk add --no-cache erofs-utils");

    // Copy pristine read-only alpine rootfs into /tmp/rootfs
    await run("rm -rf /tmp/rootfs && mkdir -p /tmp/rootfs && cp -a /run/kw-lower/kw/distro/. /tmp/rootfs/");

    // Copy updated repositories list into target rootfs
    await run("cp /etc/apk/repositories /tmp/rootfs/etc/apk/repositories");

    // Install full developer toolchain into /tmp/rootfs
    await run(`apk --root /tmp/rootfs --no-cache update && apk --root /tmp/rootfs --no-cache add ${PACKAGES.join(" ")}`);

    // Configure sane git defaults & update kw-distro / kw-image metadata (kw-distro must match [a-z0-9]+)
    await run(`
      printf 'alpinedev\\n' > /tmp/rootfs/usr/lib/kw-distro
      printf 'alpine-3.24-dev-v2\\n' > /tmp/rootfs/usr/lib/kw-image
      rm -rf /tmp/rootfs/var/cache/apk/* /tmp/rootfs/tmp/* /tmp/rootfs/usr/share/man/* /tmp/rootfs/usr/share/doc/*
      du -sh /tmp/rootfs
    `);

    // Pack EROFS image labelled kwroot (uncompressed for instant zero-CPU range reads and full kernel compatibility)
    await run("rm -f /out/alpine-dev.erofs && mkfs.erofs -L kwroot /out/alpine-dev.erofs /tmp/rootfs");
  } finally {
    await vm.stop();
  }

  // Stamp KWDISTRO header with 4 MiB boot prefetch (remaining blocks fetched lazily via HTTP Range)
  stampDistroHeader(DEV_DISTRO, "alpinedev", "alpine-3.24-dev-v2", 4 * 1024 * 1024);

  const buf = fs.readFileSync(DEV_DISTRO);
  const hdr = readDistroHeader(buf.subarray(0, 4096), buf.length);
  console.log("[build-dev-image] Built:", DEV_DISTRO, `(${(buf.length / (1024 * 1024)).toFixed(1)} MiB)`);
  console.log("[build-dev-image] KWDISTRO header:", hdr);

  // Verify completely air-gapped boot & all pre-baked toolchains!
  console.log("[build-dev-image] Verifying air-gapped boot of alpine-dev.erofs...");
  const checkVm = await createKernel({ distro: DEV_DISTRO, memoryMiB: 512 });
  try {
    const check = await checkVm.exec("/bin/sh", [
      "-c",
      "python3 --version && pip3 --version && node -v && npm -v && git --version && rg --version | head -n 1 && jq --version && sqlite3 --version && gcc --version | head -n 1 && make --version | head -n 1 && strace -V | head -n 1 && bash --version | head -n 1",
    ]);
    console.log("[verify] exit:", check.exitCode);
    console.log(check.stdout.trim());
    if (check.stderr.trim()) console.error(check.stderr.trim());
    if (check.exitCode !== 0) throw new Error("Verification failed");
  } finally {
    await checkVm.stop();
  }
  console.log("[build-dev-image] SUCCESS!");
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
