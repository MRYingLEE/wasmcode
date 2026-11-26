# WASMCode

**A 100% browser-native AI coding agent workbench running a real Linux 7.3 `aarch64` kernel in WebAssembly — zero Docker, zero backend servers, zero hosted compute.**

> **Inspiration & Credits**
> - UI, multi-thread control-plane workflow, and obsidian monochrome design system inspired by **[T3 Code](https://github.com/pingdotgg/t3code)** by Ping Labs.
> - Real Linux-in-WebAssembly kernel, SMP worker runtime, `AF_VSOCK`, 9p mounts, host commands, and RAM snapshots powered by **[`unkernel`](https://github.com/pithings/unkernel)**.

---

## What It Does

Open a browser tab and immediately boot a multi-core **Linux 7.3.4 `aarch64`** machine with **Python 3.14, pip, Node 24, npm, GCC/G++ 15, Make, Git, Ripgrep, SQLite, jq, strace** — plus support for running the real official `aarch64-musl` **Claude Code CLI** and **OpenAI Codex Rust CLI**, or a fast **Browser Agent Harness** (Anthropic, OpenAI, OpenRouter, Ollama/LM Studio, or no-key Demo mode).

Everything executes **inside your browser tab** and persists locally in IndexedDB.

---

## System Architecture

```mermaid
flowchart TB
    subgraph Host["Browser Main Thread (React 19 + Vite)"]
        UI["WASMCode Workbench UI<br/>Threads · Chat · Terminal · Editor · Diff · Live Canvas · VM"]
        CP["Control Plane & Provider Drivers<br/>ClaudeCliDriver · CodexCliDriver · NativeHarnessDriver"]
        DISC["Live Model Discovery<br/>codex app-server RPC · Anthropic /v1/models · OpenAI/OpenRouter"]
        VSOCK_API["Host AF_VSOCK API Bridge (:4100)<br/>Injects API keys from host localStorage — keys never enter Linux"]
        HCMD["Guest -> Browser Host Commands (:1020)<br/>wc-render · wc-open · wc-preview · wc-clip · wc-toast · wc-snapshot · wc-theme"]
        IDB["IndexedDB Persistence<br/>Threads · /workspace · Diff Baseline · Snapshots · ext4 Overlay"]
        FSA["File System Access API<br/>Open local folder & write back reviewed diffs"]
    end

    subgraph Worker["Web Worker(s) — Multi-Core Wasm Linux (unkernel)"]
        K["Linux 7.3.4 aarch64 Kernel + MMU + kwemu JIT<br/>(SharedArrayBuffer + Atomics SMP)"]
        ROOT["Root FS: alpine-dev.erofs<br/>Python 3.14 · Node 24 · GCC 15 · Git · rg · strace"]
        AGENTS["/opt/agents: agents.erofs (Optional, Lazy Range)<br/>Real official arm64-musl claude & codex binaries"]
        WS["/workspace (9p-over-AF_VSOCK)<br/>Live coherent MemoryFs synced to Explorer & Diff"]
        NET["Guest Networking (Optional)<br/>Wisp WebSocket TLS Relay (OAuth, pip, npm, apk)"]
    end

    subgraph Static["Static Asset Hosting (Vite / GitHub Pages / R2 / S3)"]
        ASSETS["unkernel.wasm · alpine.erofs · alpine-dev.erofs · agents.erofs<br/>Served via HTTP Range requests (+ coi-serviceworker.js on Pages)"]
    end

    UI --> CP
    CP --> DISC
    CP <-->|"vm.spawn / vm.exec (stdio)"| K
    VSOCK_API <-->|"AF_VSOCK :4100 (air-gapped key mode)"| K
    HCMD <-->|"AF_VSOCK :1020 (/run/kw/bin/wc-*)"| K
    IDB <-->|"Auto-save & ext4 block overlay"| K
    FSA <-->|"Copy in / reviewed write-back"| WS
    K --- ROOT
    K --- AGENTS
    K --- WS
    K --- NET
    ASSETS -.->|"HTTP Range 206 demand-paging"| ROOT
    ASSETS -.->|"HTTP Range 206 (prefetch: false)"| AGENTS
```

---

## How Key Subsystems Work

### 1. Dual Authentication Modes (Air-Gapped API Key vs. OAuth over Wisp)

```mermaid
sequenceDiagram
    participant CLI as Real claude / codex inside Wasm Linux
    participant NC as Guest 127.0.0.1:4100 (AF_VSOCK forwarder)
    participant Bridge as HostVsockApiBridge (Browser JS)
    participant API as Anthropic / OpenAI API

    alt Host API Key Mode (Works even Air-Gapped!)
        CLI->>NC: POST /anthropic/v1/messages (dummy key)
        NC->>Bridge: Raw HTTP over AF_VSOCK :4100
        Bridge->>API: fetch() with real API key from host localStorage
        API-->>Bridge: SSE stream
        Bridge-->>NC: Streamed HTTP response
        NC-->>CLI: Tokens & tool calls (real key NEVER enters Linux RAM)
    else OAuth Subscription Mode (Wisp Enabled)
        CLI->>API: Direct TLS over Wisp WebSocket relay (claude auth login / codex login)
        API-->>CLI: OAuth tokens persisted in IndexedDB ext4 overlay
    end
```

### 2. Guest → Browser Host Commands (`/run/kw/bin/wc-*`)

Because Linux runs inside the same browser process via `unkernel`'s `commands` bridge over `AF_VSOCK` port `1020`, normal POSIX shell commands and AI agents inside Linux can control the host browser UI directly:

| Command | What it does |
| :--- | :--- |
| `wc-render [title\|file]` | Pipes HTML or SVG from stdin (or a `/workspace` file) directly into the sandboxed **Live Canvas** tab. |
| `wc-open <path>` | Opens any `/workspace` file directly in the browser Editor drawer. |
| `wc-preview <port\|url>` | Opens the Web Preview drawer over `AF_VSOCK` to a guest HTTP server (e.g. `wc-preview 8000`). |
| `wc-clip [--paste]` | Bidirectional clipboard bridge between Wasm Linux and your host OS clipboard. |
| `wc-snapshot [label]` | Creates an instant `/workspace` time-travel checkpoint from any shell script or agent step. |
| `wc-toast <message...>` | Displays a native toast notification in the browser UI. |
| `wc-theme <theme-id>` | Switches the UI and `xterm.js` terminal theme live (`obsidian`, `paper`, `tokyo-night`, `catppuccin-mocha`, `nord`, etc.). |
| `wc-help` | Prints the guest-to-browser command reference. |

### 3. Wasm-Native Superpowers (Hard or Impossible Locally)

- **Live Linux RAM Freeze & Instant Resume (`.kwvm`)**: Calls `vm.snapshot({ stop: true, dropCaches: true })` to freeze the entire live Linux kernel, RAM, CPU state, and running processes into memory — download as `.kwvm` or wake in milliseconds via `createKernel({ restore })` without cold-booting.
- **Per-Turn Automatic Time-Travel Rewind**: Before every agent turn, WASMCode takes a zero-overhead `MemoryFs` snapshot of `/workspace`. Click **Rewind** on any prompt (or browse the **VM → Time-Travel Checkpoints** timeline) to roll back `/workspace` cleanly without git stash gymnastics.
- **Portable `.wbox.json` Sandbox Capsules & Drag-and-Drop**: Export `/workspace`, diff baseline, snapshots, threads, and theme into one `.wbox.json` file. Drag and drop any local files (or a `.wbox.json` capsule) anywhere onto the browser window to mount or restore instantly.
- **Live Provider Model Discovery**: Queries real models dynamically — Codex via `codex app-server` JSON-RPC (`model/list`), Claude via Anthropic `/v1/models` (host key or guest OAuth token) + CLI aliases, and OpenRouter/OpenAI/Ollama via `/models`.
- **Auto-Detected Guest Dev Servers**: Scans `/proc/net/tcp` & `/proc/net/tcp6` inside Linux and renders clickable port chips (`:8000`, `:3000`, etc.) to preview guest HTTP servers over `AF_VSOCK`.
- **Full Theme System & Interactive Code Blocks**: 7 built-in dark/light presets, OS `System` mode, Theme JSON import/export, sanitized Custom CSS overrides, live `xterm.js` palette sync, plus 1-click **Run** on shell blocks and **Render** on HTML/SVG blocks in chat.

---

## Tech Stack

| Layer | Technology |
| :--- | :--- |
| **UI & Workbench** | React 19, TypeScript 5.8, Vite 6, Lucide icons, custom CSS design tokens |
| **Terminal** | `@xterm/xterm` + `@xterm/addon-fit` attached to a real Linux PTY (`bash -l`) |
| **Wasm Linux Runtime** | [`unkernel`](https://github.com/pithings/unkernel) (Linux 7.3.4 `aarch64`, `kwemu` JIT, `AF_VSOCK`, 9p, SMP Workers) |
| **Root Filesystems** | Demand-paged HTTP `Range` EROFS images (`alpine.erofs`, `alpine-dev.erofs`, optional `agents.erofs`) |
| **Storage** | Browser IndexedDB (threads, `/workspace`, diff baselines, snapshots, persistent 512 MiB ext4 overlay) |
| **Static COOP/COEP** | `public/coi-serviceworker.js` for `SharedArrayBuffer` on GitHub Pages |

---

## Known Limitations & Browser Requirements

1. **WebAssembly JSPI Required**: Requires a browser supporting WebAssembly JavaScript Promise Integration (**Chrome/Edge 137+**, **Firefox 153+**, or **Safari 27+**).
2. **Memory Ceiling (`wasm32`)**: Guest RAM is capped at **2048 MiB** (default `1024 MiB`) by the 32-bit WebAssembly address space. Heavy native builds (e.g., large Rust/C++ crates) can hit OOM.
3. **CPU Emulation Speed**: `aarch64` binaries run through `unkernel`'s `kwemu` JIT inside Wasm. Python, Node, GCC, Git, and CLI agents are surprisingly snappy, but heavy compilation or giant test suites are slower than native host execution.
4. **No Nested Virtualization / Docker**: You cannot run Docker, KVM, or raw ICMP (`ping`) inside the browser Wasm guest.
5. **Networking Model (Wisp Relay)**: Guest outbound TCP/TLS uses a WebSocket-to-TCP **Wisp** relay (`DEFAULT_WISP_SERVERS`). For strict privacy or offline work, toggle **Air-gapped** mode — the Browser Harness and Host `AF_VSOCK` API Bridge still work via direct host `fetch()`.
6. **GitHub Pages Hosting Constraints**:
   - **No custom HTTP headers**: Solved automatically via [`public/coi-serviceworker.js`](public/coi-serviceworker.js), which triggers one automatic reload on first visit to enable `crossOriginIsolated` (`SharedArrayBuffer` / multi-core SMP).
   - **1 GB site artifact limit**: `alpine-dev.erofs` (~377 MiB) fits comfortably within GitHub Pages, while the optional `agents.erofs` (~655 MiB containing real `claude` + `codex` binaries) pushes total size over 1 GB if bundled together. On GitHub Pages without an external `VITE_AGENTS_DISK_URL`, WASMCode boots cleanly into full Alpine Dev Linux + Browser Harness; to include `agents.erofs`, host it on any CORS + `Range`-enabled object store (Cloudflare R2, S3, GCS) and set the `VITE_AGENTS_DISK_URL` repository variable.
7. **File System Access API**: Direct local folder open & reviewed diff write-back (`showDirectoryPicker`) works in Chromium-based browsers (Chrome, Edge, Arc, Brave). Firefox and Safari automatically fall back to file upload, `.patch` download (`git apply`), and `.tar.gz` / `.wbox.json` export.
8. **API Key Storage**: API keys are stored only in your browser's `localStorage` (never sent to any third-party backend other than the chosen model provider, and never injected into Linux guest memory).

---

## Local Development

Requires **Node.js 24+** (for WebAssembly JSPI when running `build:dev-image` / `build:agents-image`).

```bash
npm install
npm run dev
```

Open **`http://127.0.0.1:5173/`**.

> `npm install` automatically copies `unkernel.wasm` from `node_modules/unkernel` into `public/unkernel.wasm`.

### Building the Pre-Baked EROFS Images

Large `.erofs` images are `.gitignore`d to stay well under GitHub's 100 MB file limit. Build them locally anytime:

```bash
# Builds public/distros/alpine-dev.erofs (~377 MiB: Python 3.14, pip, Node 24, GCC 15, Make, Git, rg, strace)
npm run build:dev-image

# Optional: packs arm64-musl claude + codex binaries placed in /tmp/agent-bins into public/distros/agents.erofs
npm run build:agents-image
```

---

## Deploying to GitHub Pages

This repository includes two GitHub Actions workflows:

- **[`.github/workflows/ci.yml`](.github/workflows/ci.yml)** — Runs `tsc -b && vite build` on every push and pull request.
- **[`.github/workflows/deploy-pages.yml`](.github/workflows/deploy-pages.yml)** — Builds and publishes a production static site to GitHub Pages on pushes to `main` (or manual dispatch):
  1. In your GitHub repository, go to **Settings → Pages → Build and deployment** and set **Source** to **GitHub Actions**.
  2. Push to `main`. The workflow automatically:
     - Computes the right `VITE_BASE_PATH` (`/<repo>/` or `/` for `<user>.github.io`).
     - Builds and caches `alpine-dev.erofs` inside Wasm Linux on the runner (or skips it if you configured an external CDN).
     - Bundles `coi-serviceworker.js` so `SharedArrayBuffer` and multi-core SMP work on GitHub Pages.
     - Publishes `dist/` to GitHub Pages.
  3. *(Optional)* To serve `alpine-dev.erofs` and/or `agents.erofs` from Cloudflare R2, S3, or another CDN (with CORS + `Accept-Ranges: bytes`), set repository variables under **Settings → Secrets and variables → Actions → Variables**:
     - `VITE_DISTRO_BASE_URL` — e.g. `https://cdn.example.com/distros`
     - `VITE_AGENTS_DISK_URL` — e.g. `https://cdn.example.com/distros/agents.erofs`

---

## License

[MIT](LICENSE)
