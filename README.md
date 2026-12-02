# WASMCode

WASMCode runs the Claude Code and Codex CLIs inside a Linux VM in a browser tab. There is no server-side sandbox. The kernel, the agent, and your files all live in the page.

Try it at [northcutted.github.io/wasmcode](https://northcutted.github.io/wasmcode/). The first visit downloads about 86 MB.

![The WASMCode workbench: a chat thread with a diff on the left and a Linux terminal on the right](docs/screenshot.png)

*The built-in demo agent fixes a failing test without an API key. The terminal shows the vendor CLIs that the VM installed from npm.*

The VM is [`unkernel`](https://github.com/pithings/unkernel), a Linux kernel compiled to WebAssembly. WASMCode is the agent workbench built on top of it.

## Why

Mostly for fun. `unkernel` boots a real Linux kernel in a browser tab in about a second, and the next question was whether Claude Code and Codex would run on it unmodified. They do.

It turned out to be useful for a few things:

- The sandbox costs nothing to run. The site is static files, so there is no container to provision and no server to pay for.
- The agents run with their permission prompts off, in a VM that sees only the files you give it. To throw the machine away, close the tab.
- You can try an agent CLI on a computer where you cannot install anything.

It is not a faster way to work. Compiles are slow and memory stops at 2 GB. Read [Limits](#limits).

## What unkernel does and what WASMCode adds

`unkernel` does the hard part. It provides the Linux 7.3 kernel, the `aarch64` emulator, block devices, the 9p file mount, `AF_VSOCK`, ptys, RAM snapshots, and the Wisp network backend.

WASMCode adds the parts that make it an agent workbench:

- Three agent drivers run a turn: the `claude` binary, the `codex` binary, or a small agent loop in the page that calls Anthropic, OpenAI, OpenRouter, or a local model directly. A scripted demo agent needs no key.
- A key bridge keeps your API key in the page. The CLIs in the VM talk to `127.0.0.1:4100`, and the page forwards only the endpoints they need to the provider that owns the key.
- The default Pages build packages the pinned Claude Code and Codex binaries into an optional read-only image, so they are ready in the VM without a separate install. A build without that image can still download each vendor's npm package on demand.
- `/workspace` survives a reload. The page saves it to IndexedDB by content hash. Every agent turn starts with a snapshot, and you can rewind to that snapshot or undo the rewind.
- The workbench has threads, chat, a terminal on a pty, an editor, a diff view, and a preview of web servers that run in the VM.

The interface design follows [T3 Code](https://github.com/pingdotgg/t3code).

## What to expect

These numbers come from a production build served like GitHub Pages, in Chrome 158 on a Mac.

| | |
| :--- | :--- |
| First visit | About 86 MB: 73 MB of the Linux image, 11 MB of kernel, and 1.8 MB of JavaScript. The image is 377 MiB and the VM fetches only the blocks it reads. |
| Boot | About 1 second after the download, on 4 cores. |
| Install Claude Code | A 176 MB download, about 40 seconds. |
| Install Codex | A 179 MB download, about 35 seconds. |
| Disk use with both CLIs | About 660 MB on the VM's disk, which the browser keeps in IndexedDB. |
| Guest memory | 1024 MiB by default, 2048 MiB at most. |

Heavy compiles and large test suites run much slower than on your own machine, because the `aarch64` emulator is a JIT that itself runs in WebAssembly.

## Try it

You need Chrome or Edge 137+, Firefox 153+, or Safari 27+, on a desktop. The VM depends on WebAssembly JSPI.

A first visit opens a setup screen. Nothing downloads until you click **Boot Linux**.

1. Check **Claude Code**, **Codex**, or both. Setup installs each one from npm after the VM boots.
2. For each agent, choose how to sign in: **Later**, **API key**, or **Subscription**. **Later** is the default, so setup asks for no credentials unless you choose to give one.
3. Choose **Empty workspace**, or **Demo project** for a small Python repo with a failing test. With no agent checked, a scripted agent fixes the demo and needs no key.
4. Click **Boot Linux**.

You then land in an empty thread on the agent you chose. **Skip setup** boots the VM with nothing installed, and you can add agents and keys later in **Settings**, then **Providers**. Add `?setup` to the URL to see the setup screen again.

On a phone, later visits ask before they boot the VM, because a boot can download the Linux image again.

**Subscription** runs `claude auth login` or `codex login` in the terminal, and you sign in on the vendor's own site. It needs guest networking, which needs a Wisp relay. On a build that has none, setup says so and leaves the agent signed out. Read [Guest networking](#guest-networking).

The setup screen links to the source at the commit the build was made from, including the file that handles your API key.

## How your API key is handled

There are two modes, and they protect different things.

### Host key mode

The key is stored in `localStorage` and never enters the VM. The CLIs send requests to `127.0.0.1:4100` with a placeholder key. The page replaces the placeholder with the real key and forwards the request. The bridge accepts only these routes:

- Anthropic: `POST /v1/messages`, `POST /v1/messages/count_tokens`, `GET /v1/models`
- OpenAI-compatible: `POST /responses`, `POST /responses/compact`, `POST /chat/completions`, `GET /models`

Each key goes only to its own provider's host. An Anthropic key is never sent to an OpenAI-compatible base URL, and the reverse also holds.

A program in the VM cannot read the key. It can still call those routes with your key for as long as the VM runs. The CLIs run with their permission prompts turned off, so treat the VM as you would treat any agent with full access to a scratch machine.

### OAuth mode

The CLI stores its own token in the VM, in `/home/user/.claude` or `/home/user/.codex`. Any program in the VM can read that token, and the token is saved with the VM's disk in IndexedDB.

### Either mode

The page itself holds your credentials. Run a build you trust, which means your own build or a deployment whose source you have read.

## How the agent CLIs get into the VM

When a build does not include `agents.erofs`, the CLIs are not part of the Linux image. When you click **Install**:

1. The page fetches the vendor's package from `registry.npmjs.org`. The version is pinned in [`src/sandbox/agentInstall.ts`](src/sandbox/agentInstall.ts).
2. The page pipes the package into `tar` in the VM over stdin. The VM needs no network for this step.
3. The VM unpacks only the binary and checks its SHA-256 against the pinned value. A binary that does not match is deleted.
4. The VM moves the binary to `/data/wc-agents/bin`, on the persistent disk. It is still there after a reload.

Claude Code is proprietary and is used under [Anthropic's terms](https://code.claude.com/docs/en/legal-and-compliance). Codex is Apache-2.0. The default Pages workflow downloads both pinned npm packages at build time and redistributes them in `agents.erofs`; only do this where the applicable vendor terms permit it. To deploy without redistributing the CLIs, set `VITE_AGENTS_DISK_URL` to an authorized hosted image or disable **include_agents_image** in a workflow dispatch.

For a local image, install the host's `erofs-utils`, then run `npm run prepare:agent-bins` and `npm run build:agents-image`. The Pages workflow includes the agents image by default and uses the small base distro; `alpine-dev.erofs` and `agents.erofs` cannot both be bundled on Pages because of the site-size limit. In a workflow dispatch, choose one of those images.

## Guest networking

On a deployed build the VM starts without a network. The agent CLIs, the key bridge, and the in-page agent still work, because the page makes those requests itself.

`pip install`, `npm install`, `apk add`, `git clone`, and OAuth sign-in need outbound TCP from the VM. That traffic goes through a [Wisp](https://github.com/MercuryWorkshop/wisp-protocol) relay over a WebSocket. The default relay from `unkernel` accepts only a fixed list of origins, so a deployment on your own domain gets no networking from it. For that reason a deployed build starts with networking off.

To give a deployment networking, run your own relay and set it in **Settings**, then **Sandbox VM**, or at build time with `VITE_WISP_URL`. A public relay is an open TCP proxy. Restrict the origins and the destinations it accepts before you publish its address.

## Commands the VM can run in the page

Programs in the VM can drive the workbench through these commands, which are on the `PATH` in every shell.

| Command | Effect |
| :--- | :--- |
| `wc-render [title or file]` | Shows HTML or SVG from stdin, or from a `/workspace` file, in the canvas tab. |
| `wc-open <path>` | Opens a `/workspace` file in the editor. |
| `wc-preview <port or url>` | Opens the preview tab on a web server that runs in the VM. |
| `wc-clip [--paste]` | Copies stdin to your clipboard, or pastes from it. |
| `wc-snapshot [label]` | Saves a `/workspace` snapshot that you can rewind to. |
| `wc-toast <message>` | Shows a notification. |
| `wc-theme <theme-id>` | Switches the theme. |
| `wc-help` | Lists these commands. |

## Limits

- JSPI is recent. A browser without it shows an error banner and no VM.
- The guest is a 32-bit WebAssembly instance, so 2048 MiB of memory is the ceiling. Large Rust or C++ builds run out.
- Python, Node, Git, and the CLIs are usable. Compilers are slow.
- Docker, KVM, and raw ICMP do not work in the guest.
- Opening a folder from disk and writing a reviewed diff back to it needs the File System Access API, which only Chromium browsers have. Other browsers fall back to upload and to `.patch` or `.tar.gz` download.
- Two tabs that share one VM disk are untested. Use one tab per browser profile.
- Google's Antigravity CLI does not run. Its Linux arm64 build uses the `ldapr` instruction, which the `unkernel` CPU does not implement, so the binary stops with an illegal instruction when it starts. This was tested with Antigravity 1.5.18.
- Phones get a single-pane layout with a bottom bar and extra terminal keys. The layout is tested in Chromium with touch emulation. The VM is untested on real phone browsers, and a first visit still downloads about 86 MB.

## Run it locally

You need Node.js 24 or later.

```bash
npm install
npm run build:dev-image   # builds public/distros/alpine-dev.erofs inside the VM, once
npm run dev
```

Open `http://127.0.0.1:5173/`. Without `alpine-dev.erofs` the VM falls back to a 4 MB Alpine image that has no Python, Node, or GCC.

`npm install` copies `unkernel.wasm` into `public/`. That file and the two large images, `alpine-dev.erofs` and `agents.erofs`, are in `.gitignore`.

## Test it

```bash
npm test          # 48 unit tests: bridge, storage, migration, capsules, installer
npm run test:vm   # boots the real VM in Node, not run in CI
```

`npm run test:vm` checks rewind with binary files and symlinks, restore under injected failures, the bridge's status codes and cancellation, command timeouts, and a real `claude -p` and `codex exec` against a mock provider. It needs `public/distros/alpine-dev.erofs`.

Two parts of that suite are optional:

- The CLI test against the packed image runs only if `public/distros/agents.erofs` exists.
- `WASMCODE_TEST_NPM_INSTALL=1 npm run test:vm` also installs both CLIs from npm into a new disk and runs them. That downloads about 355 MB.

The storage tests include a randomized model test with a fixed seed. Set `WASMCODE_MODEL_SEED` to try another seed.

## Deploy it

The site is static files. Any host works if it serves HTTP `Range` requests.

[`.github/workflows/deploy-pages.yml`](.github/workflows/deploy-pages.yml) builds the Linux image and publishes to GitHub Pages on every push to `main`. To use it, set **Settings**, then **Pages**, then **Source** to **GitHub Actions**.

GitHub Pages cannot send the headers that `SharedArrayBuffer` needs. [`public/coi-serviceworker.js`](public/coi-serviceworker.js) adds them, at the cost of one automatic reload on a first visit.

Every first visit reads about 73 MB of the Linux image. GitHub Pages has a soft limit of 100 GB of traffic a month, which is about 1,300 first visits. If you expect more, put the images on object storage that does not charge for egress and point the build at it.

These repository variables change the build:

| Variable | Purpose |
| :--- | :--- |
| `VITE_DISTRO_BASE_URL` | Where the `.erofs` images are served from. The host must allow CORS and `Range` requests. |
| `VITE_WISP_URL` | Your Wisp relay, for guest networking. |
| `VITE_AGENTS_DISK_URL` | A packed agents image. Leave it unset for a public site. |
| `VITE_REPO_URL` | The repository that the setup screen links to. The default is the repository that runs the workflow. |

[`.github/workflows/ci.yml`](.github/workflows/ci.yml) runs the type check, the unit tests, and the build on every push and pull request.

## Licences

- WASMCode is under the [MIT License](LICENSE).
- `unkernel` declares `MIT AND GPL-2.0-only`. A build ships `unkernel.wasm`, which contains a Linux kernel under GPL-2.0. Its source is the [`unkernel` repository](https://github.com/pithings/unkernel) at the version pinned in [`package.json`](package.json). If you host a build, you distribute that kernel.
- The Alpine images contain Alpine Linux and its packages, each under its own licence. [`scripts/build-dev-image.mjs`](scripts/build-dev-image.mjs) lists what goes in.
- Claude Code and Codex are not part of this repository or of a default build. Read [How the agent CLIs get into the VM](#how-the-agent-clis-get-into-the-vm).
