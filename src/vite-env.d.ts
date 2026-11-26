/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_BASE_PATH?: string;
  readonly VITE_DISTRO_BASE_URL?: string;
  readonly VITE_AGENTS_DISK_URL?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
