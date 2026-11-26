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
