import { describe, expect, it } from "vitest";
import {
  AGENT_CLI_IDS,
  AGENT_CLI_PACKAGES,
  AGENT_INSTALL_ROOT,
  agentInstallErrorFromStderr,
  buildAgentDetectScript,
  buildAgentInstallScript,
  buildAgentRemoveScript,
  countingStream,
  parseAgentAvailability,
} from "../agentInstall";

describe("agent CLI packages", () => {
  it("pins every download to an exact version on registry.npmjs.org", () => {
    for (const id of AGENT_CLI_IDS) {
      const pkg = AGENT_CLI_PACKAGES[id];
      const url = new URL(pkg.tarballUrl);
      expect(url.protocol).toBe("https:");
      expect(url.hostname).toBe("registry.npmjs.org");
      expect(url.pathname).toContain(pkg.version);
      expect(url.pathname.endsWith(".tgz")).toBe(true);
      expect(pkg.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(pkg.tarballBytes).toBeGreaterThan(0);
      expect(pkg.binaryBytes).toBeGreaterThan(pkg.tarballBytes);
    }
  });
});

describe("buildAgentInstallScript", () => {
  it("verifies the pinned hash before the binary reaches the PATH", () => {
    const pkg = AGENT_CLI_PACKAGES.claude;
    const script = buildAgentInstallScript(pkg);
    const check = script.indexOf("sha256sum -c");
    const move = script.indexOf(`mv -f "$tmp/$member" "$root/bin/claude"`);
    expect(script).toContain(pkg.sha256);
    expect(check).toBeGreaterThan(0);
    expect(move).toBeGreaterThan(check);
  });

  it("unpacks only the binary, on the data disk, and cleans up on failure", () => {
    const pkg = AGENT_CLI_PACKAGES.codex;
    const script = buildAgentInstallScript(pkg);
    expect(script).toContain(`tar -xzf - -C "$tmp" "$member"`);
    expect(script).toContain(`member='${pkg.member}'`);
    expect(script).toContain(`tmp='${AGENT_INSTALL_ROOT}/.tmp-codex'`);
    expect(script).toContain(`trap 'rm -rf "$tmp"' EXIT`);
    expect(script.startsWith("set -eu")).toBe(true);
  });

  it("refuses to install without a data disk, with too little space, or over a mounted image", () => {
    const script = buildAgentInstallScript(AGENT_CLI_PACKAGES.claude);
    expect(script).toContain("WC_ERR:no-data-disk");
    expect(script).toContain("WC_ERR:no-space");
    expect(script).toContain("WC_ERR:image-mounted");
  });
});

describe("buildAgentRemoveScript", () => {
  it("removes one CLI's binary and version marker only", () => {
    const script = buildAgentRemoveScript("codex");
    expect(script).toContain(`'${AGENT_INSTALL_ROOT}/bin/codex'`);
    expect(script).toContain(`'${AGENT_INSTALL_ROOT}/codex.version'`);
    expect(script).not.toContain("claude");
  });
});

describe("parseAgentAvailability", () => {
  it("reads npm-installed versions", () => {
    expect(
      parseAgentAvailability("WC_AGENT_SOURCE=npm\nWC_AGENT_claude=2.1.332\nWC_AGENT_codex=0.172.0\n")
    ).toEqual({ source: "npm", claude: "2.1.332", codex: "0.172.0" });
  });

  it("reads a mounted image and a single installed CLI", () => {
    expect(parseAgentAvailability("WC_AGENT_SOURCE=image\nWC_AGENT_claude=image\nWC_AGENT_codex=image\n")).toEqual({
      source: "image",
      claude: "image",
      codex: "image",
    });
    expect(parseAgentAvailability("WC_AGENT_SOURCE=npm\nWC_AGENT_codex=0.172.0\n")).toEqual({
      source: "npm",
      claude: null,
      codex: "0.172.0",
    });
  });

  it("reports nothing for empty, unrelated, or binary-less output", () => {
    expect(parseAgentAvailability("")).toEqual({ source: "none", claude: null, codex: null });
    expect(parseAgentAvailability("WC_AGENT_SOURCE=npm\nnoise\n")).toEqual({ source: "none", claude: null, codex: null });
    expect(parseAgentAvailability("WC_AGENT_SOURCE=bogus\n")).toEqual({ source: "none", claude: null, codex: null });
  });
});

describe("buildAgentDetectScript", () => {
  it("prefers a mounted image over the npm install", () => {
    const script = buildAgentDetectScript();
    expect(script.indexOf("src=image")).toBeLessThan(script.indexOf("src=npm"));
    expect(script).toContain(`ln -sfn ${AGENT_INSTALL_ROOT} /opt/agents`);
  });
});

describe("agentInstallErrorFromStderr", () => {
  it("maps guest error markers to typed errors", () => {
    expect(agentInstallErrorFromStderr("WC_ERR:checksum\n", 21).code).toBe("checksum");
    expect(agentInstallErrorFromStderr("WC_ERR:no-data-disk\n", 20).code).toBe("no-data-disk");
    expect(agentInstallErrorFromStderr("WC_ERR:no-space\n", 23).code).toBe("no-space");
    expect(agentInstallErrorFromStderr("WC_ERR:image-mounted\n", 22).code).toBe("image-mounted");
  });

  it("keeps the tail of an unknown failure", () => {
    const err = agentInstallErrorFromStderr("tar: short read\n", 1);
    expect(err.code).toBe("failed");
    expect(err.message).toContain("tar: short read");
    expect(err.message).toContain("exit 1");
  });
});

describe("countingStream", () => {
  it("passes bytes through unchanged and reports the running total", async () => {
    const seen: number[] = [];
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2, 3]));
        controller.enqueue(new Uint8Array([4, 5]));
        controller.close();
      },
    });
    const out: number[] = [];
    const reader = source.pipeThrough(countingStream((n) => seen.push(n))).getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      out.push(...value);
    }
    expect(out).toEqual([1, 2, 3, 4, 5]);
    expect(seen).toEqual([3, 5]);
  });
});
