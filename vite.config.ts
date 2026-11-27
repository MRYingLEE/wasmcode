import fs from "node:fs";
import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";

const isolationHeaders = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "credentialless",
};

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, ".", "");
  return {
    base: env.VITE_BASE_PATH || "/",
    define: {
      // Lets the app skip probing for an agents image that this build does not ship.
      __WC_BUNDLED_AGENTS_IMAGE__: JSON.stringify(fs.existsSync("public/distros/agents.erofs")),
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
