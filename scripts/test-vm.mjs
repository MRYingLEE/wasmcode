import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createServer } from "vite";
import { bundledBoot, createImageFromKwsparse, createKernel, MemoryFs } from "unkernel/node";

const PROJECT = path.resolve(import.meta.dirname, "..");
const DEV_IMAGE = path.join(PROJECT, "public/distros/alpine-dev.erofs");
const AGENTS_IMAGE = path.join(PROJECT, "public/distros/agents.erofs");

function assert(cond, msg) {
  if (!cond) throw new Error(`Assertion failed: ${msg}`);
}

async function main() {
  if (!fs.existsSync(DEV_IMAGE)) {
    throw new Error(`Missing ${DEV_IMAGE}. Run "npm run build:dev-image" first.`);
  }

  const vite = await createServer({
    root: PROJECT,
    server: { middlewareMode: true },
    appType: "custom",
    logLevel: "error",
  });

  // Track requests + disconnects on our local mock upstream server
  const recordedRequests = [];
  let slowStreamAborted = false;
  let slowStreamStartedResolve = null;
  const slowStreamStarted = new Promise((r) => {
    slowStreamStartedResolve = r;
  });

  const mockUpstream = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const urlPath = req.url || "/";
      recordedRequests.push({
        method: req.method,
        path: urlPath,
        auth: req.headers.authorization || null,
        apiKey: req.headers["x-api-key"] || null,
      });

      // Slow-streaming endpoint to verify upstream cancellation when guest curl is killed
      if (urlPath === "/v1/models/slow-stream") {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        res.write("data: chunk-1\n\n");
        slowStreamStartedResolve?.();
        const timer = setInterval(() => {
          if (!res.destroyed) res.write("data: tick\n\n");
        }, 120);
        res.on("close", () => {
          clearInterval(timer);
          if (!res.writableEnded) {
            slowStreamAborted = true;
          }
        });
        return;
      }

      // OpenAI /v1/models
      if (req.method === "GET" && urlPath.startsWith("/v1/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ object: "list", data: [{ id: "mock-live-model" }] }));
        return;
      }

      // Anthropic /v1/messages (minimal valid SSE stream for real `claude -p`)
      if (req.method === "POST" && urlPath.startsWith("/v1/messages")) {
        if (urlPath.startsWith("/v1/messages/count_tokens")) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ input_tokens: 12 }));
          return;
        }
        res.writeHead(200, { "content-type": "text/event-stream" });
        const events = [
          ["message_start", { type: "message_start", message: { id: "msg_mock_1", type: "message", role: "assistant", model: "claude-mock", content: [], stop_reason: null, usage: { input_tokens: 10, output_tokens: 1 } } }],
          ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
          ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hello from mock Anthropic!" } }],
          ["content_block_stop", { type: "content_block_stop", index: 0 }],
          ["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 6 } }],
          ["message_stop", { type: "message_stop" }],
        ];
        for (const [name, payload] of events) {
          res.write(`event: ${name}\ndata: ${JSON.stringify(payload)}\n\n`);
        }
        res.end();
        return;
      }

      // OpenAI /v1/responses (minimal valid SSE stream for real `codex exec`)
      if (req.method === "POST" && urlPath.startsWith("/v1/responses")) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        const respObj = {
          id: "resp_mock_1",
          object: "response",
          status: "completed",
          model: "gpt-6.2-sol",
          output: [
            {
              id: "msg_mock_1",
              type: "message",
              status: "completed",
              role: "assistant",
              content: [{ type: "output_text", text: "Hello from mock OpenAI!" }],
            },
          ],
          usage: { input_tokens: 10, output_tokens: 6, total_tokens: 16 },
        };
        const events = [
          ["response.created", { type: "response.created", response: { ...respObj, status: "in_progress", output: [] } }],
          ["response.output_item.added", { type: "response.output_item.added", output_index: 0, item: { id: "msg_mock_1", type: "message", status: "in_progress", role: "assistant", content: [] } }],
          ["response.content_part.added", { type: "response.content_part.added", item_id: "msg_mock_1", output_index: 0, content_index: 0, part: { type: "output_text", text: "" } }],
          ["response.output_text.delta", { type: "response.output_text.delta", item_id: "msg_mock_1", output_index: 0, content_index: 0, delta: "Hello from mock OpenAI!" }],
          ["response.output_text.done", { type: "response.output_text.done", item_id: "msg_mock_1", output_index: 0, content_index: 0, text: "Hello from mock OpenAI!" }],
          ["response.content_part.done", { type: "response.content_part.done", item_id: "msg_mock_1", output_index: 0, content_index: 0, part: { type: "output_text", text: "Hello from mock OpenAI!" } }],
          ["response.output_item.done", { type: "response.output_item.done", output_index: 0, item: respObj.output[0] }],
          ["response.completed", { type: "response.completed", response: respObj }],
        ];
        for (const [name, payload] of events) {
          res.write(`event: ${name}\ndata: ${JSON.stringify(payload)}\n\n`);
        }
        res.end();
        return;
      }

      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: `unexpected mock path: ${urlPath}` }));
    });
  });

  await new Promise((resolve) => mockUpstream.listen(0, "127.0.0.1", resolve));
  const mockPort = mockUpstream.address().port;

  let vm = null;
  try {
    const { HostVsockApiBridge } = await vite.ssrLoadModule("/src/controlPlane/vsockApiBridge.ts");
    const {
      buildAtomicRestoreScript,
      buildRestoreRecoveryScript,
      buildUstarArchive,
    } = await vite.ssrLoadModule("/src/sandbox/workspaceArchive.ts");
    const { ExecTimeoutError, execWithDeadline } = await vite.ssrLoadModule("/src/sandbox/vmExec.ts");

    const memFs = new MemoryFs();
    const hasAgents = fs.existsSync(AGENTS_IMAGE);
    console.log(`[test:vm] Booting Wasm Linux 7.3 (alpine-dev.erofs, agents.erofs=${hasAgents})...`);
    vm = await createKernel({
      distro: DEV_IMAGE,
      disks: hasAgents ? [{ kind: "file", path: AGENTS_IMAGE, readOnly: true }] : [],
      memoryMiB: 1024,
      mounts: { "/workspace": memFs },
    });

    if (hasAgents) {
      const mnt = await vm.exec(
        "/bin/sh",
        [
          "-c",
          `mkdir -p /opt/agents
for b in /sys/class/block/wd*; do
  [ -e "$b" ] || continue
  dev=/dev/\${b##*/}
  lbl=$(dd if="$dev" bs=8 skip=136 count=2 2>/dev/null | tr -d '\\0')
  if [ "$lbl" = "kwagents" ]; then
    mount -t erofs -o ro "$dev" /opt/agents && echo "MOUNTED:$dev"
    break
  fi
done`,
        ],
        { user: "root", timeout: 15000 }
      );
      assert(mnt.stdout.includes("MOUNTED:"), `Failed to mount kwagents: ${mnt.stdout} ${mnt.stderr}`);
    }

    // -------------------------------------------------------------------------
    // TEST 1: Rewind round-trip (binary + non-.sh exec + symlink + empty dir + >255-byte path)
    // -------------------------------------------------------------------------
    console.log("\n[TEST 1] Rewind round-trip: binary, non-.sh exec, symlink, empty dir, >255-byte path");
    const binBytes = crypto.randomBytes(4096);
    binBytes[0] = 0x7f;
    binBytes[1] = 0x45;
    binBytes[2] = 0x4c;
    binBytes[3] = 0x46;
    binBytes[4] = 0x00;
    const expectedSha = crypto.createHash("sha256").update(binBytes).digest("hex");

    const longRel = `${"d".repeat(90)}/${"e".repeat(90)}/${"f".repeat(110)}.txt`;
    await vm.exec(
      "/bin/sh",
      [
        "-c",
        `mkdir -p /workspace/bin /workspace/data /workspace/empty_dir /workspace/node_modules/.bin "$(dirname "/workspace/${longRel}")" && cat > /workspace/data/sample.bin && chmod 600 /workspace/data/sample.bin && printf '#!/bin/sh\\necho ok-exec\\n' > /workspace/bin/mytool && chmod 755 /workspace/bin/mytool && ln -s ../../bin/mytool /workspace/node_modules/.bin/mytool && printf 'deep-ok\\n' > "/workspace/${longRel}"`,
      ],
      { cwd: "/workspace", input: binBytes }
    );

    // Capture full tree (files + symlinks + empty dirs) from MemoryFs
    const captured = {};
    const walk = (dir) => {
      const items = memFs.readdir(dir);
      let count = 0;
      for (const e of items) {
        if (e.name === ".git") continue;
        count++;
        const p = dir === "/" ? `/${e.name}` : `${dir}/${e.name}`;
        if (e.type === "dir") {
          const sub = walk(p);
          if (sub === 0) captured[p.slice(1)] = { kind: "dir", mode: (memFs.stat(p)?.mode ?? 0o755) & 0o7777 };
        } else if (e.type === "symlink") {
          captured[p.slice(1)] = { kind: "symlink", target: memFs.readlink(p) };
        } else if (e.type === "file") {
          captured[p.slice(1)] = {
            kind: "file",
            bytes: new Uint8Array(memFs.readFile(p)),
            mode: (memFs.stat(p)?.mode ?? 0o644) & 0o7777,
          };
        }
      }
      return count;
    };
    walk("/");

    // Destructive mutation
    await vm.exec(
      "/bin/sh",
      ["-c", "rm -rf /workspace/data /workspace/empty_dir /workspace/node_modules && echo bad > /workspace/bin/mytool && chmod 644 /workspace/bin/mytool"],
      { cwd: "/workspace" }
    );

    // Atomic same-FS staged restore using production buildAtomicRestoreScript
    const tarBytes = buildUstarArchive(captured);
    const token1 = "vmtest1";
    const restoreRes = await vm.exec(
      "/bin/sh",
      ["-c", buildAtomicRestoreScript({ token: token1, preserveGit: true, hasEntries: true })],
      {
        cwd: "/workspace",
        input: tarBytes,
      }
    );
    assert(restoreRes.exitCode === 0, `Atomic restore failed: ${restoreRes.stderr}`);

    const verify1 = await vm.exec(
      "/bin/sh",
      [
        "-c",
        `sha256sum /workspace/data/sample.bin && ls -ld /workspace/data/sample.bin /workspace/bin/mytool /workspace/node_modules/.bin/mytool /workspace/empty_dir && readlink /workspace/node_modules/.bin/mytool && /workspace/node_modules/.bin/mytool && cat "/workspace/${longRel}"`,
      ],
      { cwd: "/workspace" }
    );
    console.log(verify1.stdout.trim());
    assert(verify1.stdout.includes(expectedSha), "Binary SHA-256 mismatch after rewind");
    assert(verify1.stdout.includes("-rwxr-xr-x"), "Non-.sh executable mode lost");
    assert(verify1.stdout.includes("-rw-------"), "0600 binary mode lost");
    assert(verify1.stdout.includes("../../bin/mytool"), "Symlink target lost");
    assert(verify1.stdout.includes("ok-exec"), "Symlinked executable failed to run");
    assert(verify1.stdout.includes("deep-ok"), ">255-byte path content lost");
    console.log("  -> PASS");

    // -------------------------------------------------------------------------
    // TEST 1b: Atomic Restore Fault Injection (corrupt archive, mid-swap fail, SIGKILL mid-swap)
    // -------------------------------------------------------------------------
    console.log("\n[TEST 1b] Restore fault injection: corrupt archive, mid-swap error, SIGKILL mid-swap");
    const snapshotWorkspaceFingerprint = () => {
      const records = [];
      const walkFp = (dir) => {
        for (const e of memFs.readdir(dir).sort((a, b) => a.name.localeCompare(b.name))) {
          const p = dir === "/" ? `/${e.name}` : `${dir}/${e.name}`;
          if (e.type === "dir") {
            const st = memFs.stat(p);
            records.push(`D:${p}:${((st?.mode ?? 0o755) & 0o7777).toString(8)}`);
            walkFp(p);
          } else if (e.type === "symlink") {
            records.push(`L:${p}:${memFs.readlink(p)}`);
          } else if (e.type === "file") {
            const st = memFs.stat(p);
            const h = crypto.createHash("sha256").update(memFs.readFile(p)).digest("hex");
            records.push(`F:${p}:${((st?.mode ?? 0o644) & 0o7777).toString(8)}:${h}`);
          }
        }
      };
      walkFp("/");
      return records.join("\n");
    };

    const baselineFingerprint = snapshotWorkspaceFingerprint();
    const alternateArchive = buildUstarArchive({
      "alpha/new.txt": { kind: "file", bytes: Buffer.from("should-never-stick-1"), mode: 0o644 },
      "beta/new.txt": { kind: "file", bytes: Buffer.from("should-never-stick-2"), mode: 0o644 },
      "gamma/new.txt": { kind: "file", bytes: Buffer.from("should-never-stick-3"), mode: 0o644 },
    });

    // Fault A: Corrupt tar archive
    const corruptRes = await vm.exec(
      "/bin/sh",
      ["-c", buildAtomicRestoreScript({ token: "fault_corrupt", preserveGit: true, hasEntries: true })],
      {
        cwd: "/workspace",
        input: Buffer.from("NOT_A_VALID_TAR_STREAM_0123456789".repeat(20)),
      }
    );
    assert(corruptRes.exitCode !== 0, "Expected corrupt tar archive to fail");
    assert(
      snapshotWorkspaceFingerprint() === baselineFingerprint,
      "Workspace mutated after corrupt tar failure!"
    );
    console.log("  Fault A (corrupt archive): byte-identical -> PASS");

    // Fault B: Failure halfway through Phase 3 swap (after moving 1 staged entry into /workspace)
    const swapFailRes = await vm.exec(
      "/bin/sh",
      [
        "-c",
        buildAtomicRestoreScript({
          token: "fault_swap",
          preserveGit: true,
          hasEntries: true,
          faultInject: { failAfterSwapItems: 1 },
        }),
      ],
      {
        cwd: "/workspace",
        input: alternateArchive,
      }
    );
    assert(swapFailRes.exitCode !== 0, "Expected injected mid-swap failure to exit non-zero");
    assert(
      snapshotWorkspaceFingerprint() === baselineFingerprint,
      "Workspace not rolled back byte-identically after mid-swap failure!"
    );
    console.log("  Fault B (mid-swap failure): byte-identical -> PASS");

    // Fault C: SIGKILL mid-swap (no shell rollback/trap can run) -> host recovery script restores /workspace
    const killMarker = "/tmp/wc-swap-in-progress";
    await vm.exec("/bin/sh", ["-c", `rm -f ${killMarker}`]);
    const killToken = "fault_kill";
    const killScript = buildAtomicRestoreScript({
      token: killToken,
      preserveGit: true,
      hasEntries: true,
      faultInject: { markerFileWhenSwapping: killMarker, sleepDuringSwapSec: 15 },
    });
    const killProc = await vm.spawn("/bin/sh", ["-c", killScript], {
      pty: false,
      cwd: "/workspace",
    });
    const writer = killProc.stdin.getWriter();
    await writer.write(alternateArchive);
    await writer.close();

    // Wait until Phase 3 swap has moved 1 staged item into /workspace and paused
    const markerDeadline = Date.now() + 10000;
    let sawMarker = false;
    while (Date.now() < markerDeadline) {
      const check = await vm.exec("/bin/sh", ["-c", `[ -f ${killMarker} ] && echo HIT || true`]);
      if (check.stdout.includes("HIT")) {
        sawMarker = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 40));
    }
    assert(sawMarker, "Timed out waiting for mid-swap kill point");
    killProc.kill("SIGKILL");
    await killProc.exit?.catch?.(() => {});

    // Verify /workspace was genuinely mid-swap (dirty) before host recovery runs!
    const dirtyBeforeRecovery = snapshotWorkspaceFingerprint();
    assert(dirtyBeforeRecovery !== baselineFingerprint, "Expected /workspace to be mid-swap before recovery");

    // Run host-triggered idempotent recovery script
    const recRes = await vm.exec(
      "/bin/sh",
      ["-c", buildRestoreRecoveryScript(killToken, true)],
      { cwd: "/workspace" }
    );
    assert(recRes.exitCode === 0, `Recovery script failed: ${recRes.stderr}`);
    const afterRecovery = snapshotWorkspaceFingerprint();
    assert(
      afterRecovery === baselineFingerprint,
      "Workspace not byte-identical after SIGKILL mid-swap + host recovery!"
    );
    console.log("  Fault C (SIGKILL mid-swap + host recovery): byte-identical -> PASS");

    // -------------------------------------------------------------------------
    // TEST 2: Bridge status codes (404, 401, 403, 405, 200)
    // -------------------------------------------------------------------------
    console.log("\n[TEST 2] HostVsockApiBridge status codes (404, 401, 403, 405, 200)");
    let activeSettings = {
      provider: "openai",
      apiKey: "sk-test-openai-only",
      anthropicApiKey: "",
      openaiApiKey: "sk-test-openai-only",
      model: "default",
      baseUrl: `http://127.0.0.1:${mockPort}/v1`,
      permissionMode: "auto",
      enableNetwork: false,
      wispUrl: "",
      memoryMiB: 1024,
      cpus: 1,
      distro: "alpine-dev",
      persistLinuxDisk: false,
      enableRealClis: hasAgents,
    };

    const bridge = new HostVsockApiBridge(() => activeSettings);
    await bridge.start(vm);

    const r404 = await vm.exec("/bin/sh", ["-c", "curl -sS -o /dev/null -w '%{http_code}' http://127.0.0.1:4100/unknown"]);
    const r401 = await vm.exec("/bin/sh", ["-c", "curl -sS -o /dev/null -w '%{http_code}' -X POST -d '{}' http://127.0.0.1:4100/anthropic/v1/messages"]);
    const r403 = await vm.exec("/bin/sh", ["-c", "curl -sS -o /dev/null -w '%{http_code}' http://127.0.0.1:4100/openai/v1/files"]);
    const r405 = await vm.exec("/bin/sh", ["-c", "curl -sS -o /dev/null -w '%{http_code}' http://127.0.0.1:4100/openai/v1/responses"]);
    const r200 = await vm.exec("/bin/sh", ["-c", "curl -sS -i http://127.0.0.1:4100/openai/v1/models"]);
    console.log(`  codes: 404=${r404.stdout} 401=${r401.stdout} 403=${r403.stdout} 405=${r405.stdout} 200=${r200.stdout.split("\r\n")[0]}`);
    assert(r404.stdout === "404", `Expected 404, got ${r404.stdout}`);
    assert(r401.stdout === "401", `Expected 401, got ${r401.stdout}`);
    assert(r403.stdout === "403", `Expected 403, got ${r403.stdout}`);
    assert(r405.stdout === "405", `Expected 405, got ${r405.stdout}`);
    assert(r200.stdout.includes("200 OK") && r200.stdout.includes("mock-live-model"), "Expected 200 OK");
    console.log("  -> PASS");

    // -------------------------------------------------------------------------
    // TEST 3: Upstream cancellation when guest curl is killed mid-stream
    // -------------------------------------------------------------------------
    console.log("\n[TEST 3] Upstream cancellation when guest curl is killed mid-stream");
    const slowProc = await vm.spawn(
      "/bin/sh",
      ["-c", "exec curl -sSN http://127.0.0.1:4100/openai/v1/models/slow-stream"],
      { pty: false, cwd: "/workspace" }
    );
    await slowStreamStarted;
    // Wait briefly for first chunk then SIGKILL curl inside the guest
    await new Promise((r) => setTimeout(r, 180));
    slowProc.kill("SIGKILL");
    await slowProc.exit?.catch?.(() => {});
    // Poll up to 2s for upstream close event
    const abortDeadline = Date.now() + 2000;
    while (!slowStreamAborted && Date.now() < abortDeadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    console.log(`  mock upstream saw early disconnect: ${slowStreamAborted}`);
    assert(slowStreamAborted, "Mock upstream did NOT observe disconnect after guest curl was killed!");
    console.log("  -> PASS");

    // -------------------------------------------------------------------------
    // TEST 4: Real `claude -p` & `codex exec` through HostVsockApiBridge
    // -------------------------------------------------------------------------
    // Runs both real CLIs against the mock upstream through a bridge. Shared by TEST 4 and TEST 6.
    const runRealClis = async (vm, bridge) => {

      // 4a) Real Claude CLI
      activeSettings = {
        ...activeSettings,
        provider: "anthropic",
        anthropicApiKey: "sk-ant-mock-test",
        openaiApiKey: "",
        apiKey: "",
        baseUrl: `http://127.0.0.1:${mockPort}`,
      };
      const beforeClaudeIdx = recordedRequests.length;
      const beforeClaudeLogs = bridge.getLogs().length;

      await vm.exec(
        "/bin/sh",
        [
          "-c",
          `mkdir -p /home/user && cat > /home/user/.claude.json <<'EOF'
{"hasCompletedOnboarding":true,"lastOnboardingVersion":"2.1.332","customApiKeyResponses":{"approved":["-host-proxy-isolated","host-proxy-isolated"],"rejected":[]},"projects":{"/workspace":{"hasTrustDialogAccepted":true}}}
EOF`,
        ],
        { cwd: "/workspace" }
      );

      const claudeRes = await vm.exec(
        "/opt/agents/bin/claude",
        [
          "-p",
          "--verbose",
          "--output-format",
          "stream-json",
          "--include-partial-messages",
          "--dangerously-skip-permissions",
          "Reply with hi",
        ],
        {
          cwd: "/workspace",
          timeout: 60000,
          env: {
            HOME: "/home/user",
            ANTHROPIC_BASE_URL: "http://127.0.0.1:4100/anthropic",
            ANTHROPIC_API_KEY: "sk-ant-host-proxy-isolated",
            CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
            DISABLE_AUTOUPDATER: "1",
            DISABLE_TELEMETRY: "1",
            DISABLE_ERROR_REPORTING: "1",
          },
        }
      );
      const claudeReqs = recordedRequests.slice(beforeClaudeIdx);
      const claudeBridgeLogs = bridge.getLogs().slice(0, bridge.getLogs().length - beforeClaudeLogs);
      console.log(
        `  claude exit=${claudeRes.exitCode}, bridgeLogs=`,
        claudeBridgeLogs.map((l) => `${l.method} ${l.path} -> ${l.status}`),
        "upstream=",
        claudeReqs.map((r) => `${r.method} ${r.path}`)
      );
      assert(
        claudeRes.stdout.includes("Hello from mock Anthropic!"),
        `Claude CLI did not emit mock reply. stderr=${claudeRes.stderr.slice(0, 400)}`
      );
      const claudeRejected = claudeBridgeLogs.filter((l) => l.status === 403 || l.status === 404 || l.status === 405);
      console.log(`  claude rejected routes: ${claudeRejected.length}`);

      // 4b) Real Codex CLI
      activeSettings = {
        ...activeSettings,
        provider: "openai",
        anthropicApiKey: "",
        openaiApiKey: "sk-openai-mock-test",
        apiKey: "",
        baseUrl: `http://127.0.0.1:${mockPort}/v1`,
      };
      const beforeCodexIdx = recordedRequests.length;
      const beforeCodexLogs = bridge.getLogs().length;

      await vm.exec(
        "/bin/sh",
        [
          "-c",
          `mkdir -p /home/user/.codex && cat > /home/user/.codex/config.toml <<'EOF'
[model_providers.host_vsock]
name = "Host VSOCK OpenAI Bridge"
base_url = "http://127.0.0.1:4100/openai/v1"
env_key = "OPENAI_API_KEY"
wire_api = "responses"
supports_websockets = false

[projects."/workspace"]
trust_level = "trusted"
EOF`,
        ],
        { cwd: "/workspace" }
      );

      const codexRes = await vm.exec(
        "/opt/agents/bin/codex",
        [
          "exec",
          "--json",
          "-c",
          'model_provider="host_vsock"',
          "--disable",
          "responses_websockets",
          "--disable",
          "responses_websockets_v2",
          "--dangerously-bypass-approvals-and-sandbox",
          "--skip-git-repo-check",
          "-C",
          "/workspace",
          "Reply with hi",
        ],
        {
          cwd: "/workspace",
          timeout: 60000,
          env: {
            HOME: "/home/user",
            CODEX_HOME: "/home/user/.codex",
            OPENAI_API_KEY: "sk-host-proxy-isolated",
            NO_COLOR: "1",
          },
        }
      );
      const codexReqs = recordedRequests.slice(beforeCodexIdx);
      const codexBridgeLogs = bridge.getLogs().slice(0, bridge.getLogs().length - beforeCodexLogs);
      console.log(
        `  codex exit=${codexRes.exitCode}, bridgeLogs=`,
        codexBridgeLogs.map((l) => `${l.method} ${l.path} -> ${l.status}`),
        "upstream=",
        codexReqs.map((r) => `${r.method} ${r.path}`)
      );
      assert(
        codexRes.stdout.includes("Hello from mock OpenAI!"),
        `Codex CLI did not emit mock reply. stderr=${codexRes.stderr.slice(0, 400)}`
      );
      const codexRejected = codexBridgeLogs.filter((l) => l.status === 403 || l.status === 404 || l.status === 405);
      console.log(`  codex rejected routes: ${codexRejected.length}`);
    };

    if (hasAgents) {
      console.log("\n[TEST 4] Real `claude -p` and `codex exec` through HostVsockApiBridge");
      await runRealClis(vm, bridge);
      console.log("  -> PASS");
    } else {
      console.log("\n[TEST 4] Skipped (public/distros/agents.erofs not present)");
    }

    bridge.stop();

    // -------------------------------------------------------------------------
    // TEST 5: Real execution deadline (`sleep 60` with 1s timeout returns fast & kills process)
    // -------------------------------------------------------------------------
    console.log("\n[TEST 5] Real execution deadline (sleep 60 with 1000ms timeout)");
    const t0 = performance.now();
    let caughtTimeout = null;
    try {
      await execWithDeadline(vm, "/bin/sh", ["-c", "echo before-sleep; sleep 60"], {
        cwd: "/workspace",
        timeoutMs: 1000,
      });
    } catch (err) {
      caughtTimeout = err;
    }
    const elapsedMs = Math.round(performance.now() - t0);
    assert(
      caughtTimeout instanceof ExecTimeoutError,
      `Expected ExecTimeoutError, got ${caughtTimeout}`
    );
    assert(elapsedMs >= 900 && elapsedMs < 5000, `Expected ~1000ms elapsed, got ${elapsedMs}ms`);
    assert(
      caughtTimeout.stdout.includes("before-sleep"),
      `Expected partial stdout "before-sleep", got ${JSON.stringify(caughtTimeout.stdout)}`
    );
    const psAfter = await execWithDeadline(vm, "/bin/sh", ["-c", "ps -o pid,ppid,args"], {
      cwd: "/workspace",
      timeoutMs: 5000,
    });
    const sleepStillAlive = psAfter.stdout
      .split("\n")
      .some((line) => line.includes("sleep 60") && !line.includes("ps -o"));
    console.log(
      `  killed after ${elapsedMs}ms, partial stdout=${JSON.stringify(caughtTimeout.stdout.trim())}, sleepStillAlive=${sleepStillAlive}`
    );
    assert(!sleepStillAlive, `sleep 60 survived timeout kill!\n${psAfter.stdout}`);
    console.log("  -> PASS");

    // -------------------------------------------------------------------------
    // TEST 6: Install both CLIs from npm into a fresh persistent disk, then run them
    // -------------------------------------------------------------------------
    if (process.env.WASMCODE_TEST_NPM_INSTALL === "1") {
      console.log("\n[TEST 6] Install claude and codex from npm (host fetch piped to guest tar), then run them");
      await vm.stop().catch(() => {});
      vm = null;

      const {
        AGENT_CLI_PACKAGES,
        agentInstallErrorFromStderr,
        buildAgentDetectScript,
        buildAgentInstallScript,
        buildAgentRemoveScript,
        parseAgentAvailability,
      } = await vite.ssrLoadModule("/src/sandbox/agentInstall.ts");

      const dataImg = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "wasmcode-vm-")), "data.img");
      const kernelModule = await WebAssembly.compile(
        fs.readFileSync(path.join(PROJECT, "node_modules/unkernel/dist/unkernel.wasm"))
      );
      await createImageFromKwsparse(dataImg, bundledBoot(kernelModule).datadisk);

      try {
        vm = await createKernel({
          distro: DEV_IMAGE,
          disks: [{ kind: "file", path: dataImg }],
          memoryMiB: 1024,
          mounts: { "/workspace": new MemoryFs() },
        });
        const sh = (script, opts = {}) =>
          execWithDeadline(vm, "/bin/sh", ["-c", script], { user: "root", cwd: "/", timeoutMs: 60000, ...opts });

        const before = parseAgentAvailability((await sh(buildAgentDetectScript())).stdout);
        assert(before.source === "none" && !before.claude && !before.codex, `Expected no CLIs, got ${JSON.stringify(before)}`);

        const tarballs = {};
        for (const id of ["claude", "codex"]) {
          const pkg = AGENT_CLI_PACKAGES[id];
          const t = performance.now();
          const resp = await fetch(pkg.tarballUrl);
          assert(resp.ok, `registry answered ${resp.status} for ${pkg.tarballUrl}`);
          tarballs[id] = Buffer.from(await resp.arrayBuffer());
          assert(
            tarballs[id].byteLength === pkg.tarballBytes,
            `${id} tarball is ${tarballs[id].byteLength} bytes, pinned ${pkg.tarballBytes}`
          );
          console.log(`  downloaded ${id} ${pkg.version}: ${tarballs[id].byteLength} bytes in ${Math.round(performance.now() - t)}ms`);
        }
        const streamOf = (buf) => new Blob([buf]).stream();
        const install = (pkg, input) =>
          sh(buildAgentInstallScript(pkg), { input, timeoutMs: 10 * 60 * 1000 });

        // 6a) A wrong pinned hash is refused and leaves nothing on the PATH
        const badPkg = { ...AGENT_CLI_PACKAGES.claude, sha256: "0".repeat(64) };
        const bad = await install(badPkg, streamOf(tarballs.claude));
        assert(bad.exitCode !== 0, "Install with a wrong hash must fail");
        assert(agentInstallErrorFromStderr(bad.stderr, bad.exitCode).code === "checksum", `Expected checksum error, got ${bad.stderr}`);

        // 6b) A truncated download is refused and leaves nothing on the PATH
        const cut = await install(AGENT_CLI_PACKAGES.codex, streamOf(tarballs.codex.subarray(0, 40 * 1024 * 1024)));
        assert(cut.exitCode !== 0, "Install from a truncated tarball must fail");
        const leftovers = await sh("ls -A /data/wc-agents/bin 2>/dev/null; ls -A /data/wc-agents | grep tmp || true");
        assert(leftovers.stdout.trim() === "", `Failed installs left files behind: ${leftovers.stdout}`);
        console.log("  wrong hash and truncated download both refused, nothing left behind");

        // 6c) Real installs
        for (const id of ["claude", "codex"]) {
          const t = performance.now();
          const res = await install(AGENT_CLI_PACKAGES[id], streamOf(tarballs[id]));
          assert(res.exitCode === 0 && res.stdout.includes("WC_INSTALLED"), `${id} install failed: ${res.stderr}`);
          console.log(`  installed ${id} in ${Math.round(performance.now() - t)}ms`);
        }
        const after = parseAgentAvailability((await sh(buildAgentDetectScript())).stdout);
        assert(
          after.source === "npm" &&
            after.claude === AGENT_CLI_PACKAGES.claude.version &&
            after.codex === AGENT_CLI_PACKAGES.codex.version,
          `Unexpected availability ${JSON.stringify(after)}`
        );
        const versions = await sh("/opt/agents/bin/claude --version; /opt/agents/bin/codex --version");
        console.log(`  ${versions.stdout.trim().split("\n").join(" | ")}`);

        // 6d) The npm-installed binaries complete a real turn through the bridge
        const bridge6 = new HostVsockApiBridge(() => activeSettings);
        await bridge6.start(vm);
        try {
          await runRealClis(vm, bridge6);
        } finally {
          bridge6.stop();
        }

        // 6e) Remove deletes one CLI and keeps the other
        await sh(buildAgentRemoveScript("codex"));
        const removed = parseAgentAvailability((await sh(buildAgentDetectScript())).stdout);
        assert(removed.claude && !removed.codex, `Unexpected availability after remove ${JSON.stringify(removed)}`);
        console.log("  -> PASS");
      } finally {
        if (vm) await vm.stop().catch(() => {});
        vm = null;
        fs.rmSync(path.dirname(dataImg), { recursive: true, force: true });
      }
    } else {
      console.log("\n[TEST 6] Skipped (set WASMCODE_TEST_NPM_INSTALL=1; downloads about 355 MB from npm)");
    }

    console.log("\nALL VM INTEGRATION TESTS PASSED!");
  } finally {
    if (vm) await vm.stop().catch(() => {});
    mockUpstream.close();
    await vite.close();
  }
}

main().catch((err) => {
  console.error("\n[test:vm] FAILED:", err);
  process.exit(1);
});
