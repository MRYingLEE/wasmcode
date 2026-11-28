import { execSync } from "node:child_process";
import fs from "node:fs";
import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";

const isolationHeaders = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "credentialless",
};

/** The commit this build comes from, so the page can link to the source it runs. */
function buildCommit(): string {
  if (process.env.GITHUB_SHA) return process.env.GITHUB_SHA;
  try {
    return execSync("git rev-parse HEAD", { stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
  } catch {
    return "";
  }
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, ".", "");
  // A fork deployed by its own workflow links to its own source.
  const repoUrl =
    env.VITE_REPO_URL ||
    (process.env.GITHUB_REPOSITORY
      ? `https://github.com/${process.env.GITHUB_REPOSITORY}`
      : "https://github.com/northcutted/wasmcode");
  return {
    base: env.VITE_BASE_PATH || "/",
    define: {
      // Lets the app skip probing for an agents image that this build does not ship.
      __WC_BUNDLED_AGENTS_IMAGE__: JSON.stringify(fs.existsSync("public/distros/agents.erofs")),
      __WC_COMMIT__: JSON.stringify(buildCommit()),
      __WC_REPO_URL__: JSON.stringify(repoUrl.replace(/\/+$/, "")),
    },
    plugins: [react()],
    optimizeDeps: {
      exclude: ["unkernel"],
    },
    server: {
      port: 5173,
      headers: isolationHeaders,
    },
    preview: {
      port: 4173,
      headers: isolationHeaders,
    },
  };
});
