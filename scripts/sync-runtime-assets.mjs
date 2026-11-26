import fs from "node:fs";
import path from "node:path";

const srcWasm = path.resolve("node_modules/unkernel/dist/unkernel.wasm");
const dstWasm = path.resolve("public/unkernel.wasm");

if (!fs.existsSync(srcWasm)) {
  console.warn("[sync-runtime-assets] node_modules/unkernel/dist/unkernel.wasm not found; skipping.");
  process.exit(0);
}

fs.mkdirSync(path.dirname(dstWasm), { recursive: true });

const needCopy =
  !fs.existsSync(dstWasm) || fs.statSync(srcWasm).size !== fs.statSync(dstWasm).size;

if (needCopy) {
  fs.copyFileSync(srcWasm, dstWasm);
  const mb = (fs.statSync(dstWasm).size / (1024 * 1024)).toFixed(1);
  console.log(`[sync-runtime-assets] Synced public/unkernel.wasm (${mb} MiB)`);
}
