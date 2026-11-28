/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_BASE_PATH?: string;
  readonly VITE_DISTRO_BASE_URL?: string;
  readonly VITE_AGENTS_DISK_URL?: string;
  readonly VITE_WISP_URL?: string;
  readonly VITE_REPO_URL?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}

/** True when public/distros/agents.erofs existed at build time. Set in vite.config.ts. */
declare const __WC_BUNDLED_AGENTS_IMAGE__: boolean;

/** The full commit hash this build comes from, or "" outside a git checkout. Set in vite.config.ts. */
declare const __WC_COMMIT__: string;

/** The repository this build comes from, with no trailing slash. Set in vite.config.ts. */
declare const __WC_REPO_URL__: string;
