export const STARTER_FILES: Record<string, string> = {
  "README.md": `# Browser Wasm Sandbox Workspace

You are running inside a **real Linux 7.x kernel compiled to WebAssembly** (\`unkernel\`),
booting **Alpine Linux 3.24 (\`aarch64\`)** with a pre-baked developer toolchain right inside your browser tab.

## Pre-baked Air-gapped Toolchain (\`alpine-dev\`)
- \`python3\`, \`node\`, \`npm\`, \`git\`, \`rg\` (ripgrep), \`bash\`, \`jq\`, \`sqlite3\`, \`curl\`, \`diff\`, \`patch\`
- Persistent \`/workspace\` saved automatically to browser IndexedDB
- Persistent Linux root overlay disk (installed packages survive reloads)
- Live **Changes** tab with \`git apply\` patch export & direct local-folder write-back

## Workspace Layout

- \`src/log_analyzer.py\` — HTTP access-log analyzer in Python (contains a subtle bug!)
- \`tests/test_analyzer.py\` — Automated \`unittest\` test suite
- \`data/access.log\` — Sample request logs
- \`web/index.html\` & \`web/serve.sh\` — Static dashboard served over \`AF_VSOCK\` on port 8000

## Try asking the agent

1. *"Run the Python test suite, find the bug in src/log_analyzer.py, fix it, and verify tests pass."*
2. *"Inspect the Linux kernel and pre-baked Python, Node, Git, and Ripgrep versions."*
3. *"Build an interactive metrics dashboard in web/index.html and serve it on port 8000."*
`,

  "src/log_analyzer.py": `"""HTTP access-log metrics analyzer."""
from dataclasses import dataclass
from pathlib import Path
from typing import List


@dataclass
class LogMetrics:
    total: int
    errors: int
    error_rate: float
    avg_ms: int
    p95_ms: int
    max_ms: int


def parse_log(text: str) -> LogMetrics:
    latencies: List[int] = []
    errors = 0

    for raw in text.splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        parts = line.split()
        if len(parts) < 4:
            continue

        status = int(parts[2])
        ms = int(parts[3])
        latencies.append(ms)

        # BUG: 4xx client errors (400-499) should also be counted as errors!
        if status >= 500:
            errors += 1

    total = len(latencies)
    if total == 0:
        return LogMetrics(0, 0, 0.0, 0, 0, 0)

    latencies.sort()
    avg_ms = round(sum(latencies) / total)
    p95_index = max(0, int((0.95 * total) + 0.999999) - 1)
    p95_ms = latencies[min(p95_index, total - 1)]
    error_rate = round((errors * 100.0) / total, 1)
    return LogMetrics(total, errors, error_rate, avg_ms, p95_ms, latencies[-1])


def format_metrics(m: LogMetrics) -> str:
    return (
        f"total={m.total} errors={m.errors} error_rate={m.error_rate:.1f}% "
        f"avg_ms={m.avg_ms} p95_ms={m.p95_ms} max_ms={m.max_ms}"
    )


if __name__ == "__main__":
    import sys

    path = Path(sys.argv[1] if len(sys.argv) > 1 else "data/access.log")
    print(format_metrics(parse_log(path.read_text())))
`,

  "tests/test_analyzer.py": `import unittest
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "src"))
from log_analyzer import format_metrics, parse_log


class TestLogAnalyzer(unittest.TestCase):
    def test_sample_access_log(self):
        log_path = Path(__file__).resolve().parent.parent / "data" / "access.log"
        metrics = parse_log(log_path.read_text())
        self.assertEqual(metrics.total, 10)
        self.assertEqual(metrics.errors, 4, "Both 4xx and 5xx responses count as errors")
        self.assertEqual(metrics.error_rate, 40.0)
        self.assertEqual(metrics.avg_ms, 103)
        self.assertEqual(metrics.p95_ms, 420)
        self.assertEqual(metrics.max_ms, 420)
        self.assertEqual(
            format_metrics(metrics),
            "total=10 errors=4 error_rate=40.0% avg_ms=103 p95_ms=420 max_ms=420",
        )

    def test_empty_log(self):
        metrics = parse_log("# comment only\\n")
        self.assertEqual(metrics.total, 0)
        self.assertEqual(metrics.errors, 0)


if __name__ == "__main__":
    unittest.main()
`,

  "data/access.log": `# METHOD PATH STATUS LATENCY_MS
GET /api/health 200 12
GET /api/users 200 45
POST /api/login 401 28
GET /api/orders 200 84
GET /api/orders/999 404 19
POST /api/checkout 500 310
GET /api/products 200 62
DELETE /api/session 204 15
GET /api/report 503 420
GET /api/profile 200 35
`,

  "web/index.html": `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Wasm Linux Sandbox Preview</title>
  <style>
    body { font-family: system-ui, sans-serif; background: #141413; color: #ecebe6; padding: 32px; }
    .card { max-width: 560px; margin: 0 auto; padding: 24px; border-radius: 12px; background: #1d1d1a; border: 1px solid #2e2e29; }
    h1 { margin-top: 0; color: #d97757; font-size: 20px; }
    code { background: #111110; padding: 2px 6px; border-radius: 4px; color: #86efac; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Served from Linux in WebAssembly</h1>
    <p>This HTML page is served directly over <code>AF_VSOCK</code> from a Linux process running inside your browser tab.</p>
    <p>Ask the agent to edit <code>/workspace/web/index.html</code> and refresh the Preview tab!</p>
  </div>
</body>
</html>
`,

  "web/handler.sh": `#!/bin/sh
# Minimal HTTP/1.1 handler invoked per connection by nc -lk -e
FILE="/workspace/web/index.html"
LEN="$(wc -c < "$FILE" | tr -d ' ')"
printf 'HTTP/1.1 200 OK\\r\\nContent-Type: text/html; charset=utf-8\\r\\nContent-Length: %s\\r\\nConnection: close\\r\\n\\r\\n' "$LEN"
cat "$FILE"
`,

  "web/serve.sh": `#!/bin/sh
set -eu
pkill -f "web/handler.sh" 2>/dev/null || true
chmod +x /workspace/web/handler.sh
nohup nc -lk -s 127.0.0.1 -p 8000 -e /workspace/web/handler.sh </dev/null >/tmp/web.log 2>&1 &
sleep 0.2
echo "Serving /workspace/web/index.html on http://127.0.0.1:8000 (PID $!)"
`,
};
