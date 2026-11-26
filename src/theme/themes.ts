export interface TerminalPalette {
  background: string;
  foreground: string;
  cursor: string;
  selectionBackground: string;
  black: string;
  red: string;
  green: string;
  yellow: string;
  blue: string;
  magenta: string;
  cyan: string;
  white: string;
}

export interface T3ThemeDefinition {
  id: string;
  name: string;
  appearance: "dark" | "light";
  vars: Record<string, string>;
  terminal: TerminalPalette;
  customCss?: string;
}

export type AppearancePreference = "system" | "dark" | "light";

export interface ThemeSettingsState {
  themeId: string;
  appearance: AppearancePreference;
  customThemes: T3ThemeDefinition[];
  customCss: string;
}

export const BUILT_IN_THEMES: T3ThemeDefinition[] = [
  {
    id: "obsidian",
    name: "Obsidian (Dark)",
    appearance: "dark",
    vars: {
      "--bg": "#09090b",
      "--bg-sidebar": "#0d0d10",
      "--bg-elevated": "#111114",
      "--bg-surface": "#18181c",
      "--bg-hover": "#202026",
      "--bg-active": "#272730",
      "--border": "rgba(255, 255, 255, 0.075)",
      "--border-strong": "rgba(255, 255, 255, 0.13)",
      "--border-focus": "rgba(255, 255, 255, 0.25)",
      "--text": "#f4f4f5",
      "--text-secondary": "#d4d4d8",
      "--text-muted": "#a1a1aa",
      "--text-dim": "#71717a",
      "--accent": "#f4f4f5",
      "--accent-fg": "#09090b",
      "--code-bg": "#0c0c0f",
    },
    terminal: {
      background: "#09090b",
      foreground: "#e4e4e7",
      cursor: "#f4f4f5",
      selectionBackground: "rgba(255, 255, 255, 0.16)",
      black: "#18181b",
      red: "#f87171",
      green: "#4ade80",
      yellow: "#fbbf24",
      blue: "#60a5fa",
      magenta: "#c084fc",
      cyan: "#22d3ee",
      white: "#f4f4f5",
    },
  },
  {
    id: "paper",
    name: "Paper (Light)",
    appearance: "light",
    vars: {
      "--bg": "#ffffff",
      "--bg-sidebar": "#f6f6f7",
      "--bg-elevated": "#fafafa",
      "--bg-surface": "#f1f1f4",
      "--bg-hover": "#e7e7ec",
      "--bg-active": "#dcdce3",
      "--border": "rgba(0, 0, 0, 0.08)",
      "--border-strong": "rgba(0, 0, 0, 0.14)",
      "--border-focus": "rgba(0, 0, 0, 0.3)",
      "--text": "#18181b",
      "--text-secondary": "#27272a",
      "--text-muted": "#52525b",
      "--text-dim": "#71717a",
      "--accent": "#18181b",
      "--accent-fg": "#ffffff",
      "--code-bg": "#f4f4f6",
    },
    terminal: {
      background: "#fafafa",
      foreground: "#18181b",
      cursor: "#18181b",
      selectionBackground: "rgba(24, 24, 27, 0.15)",
      black: "#18181b",
      red: "#dc2626",
      green: "#16a34a",
      yellow: "#ca8a04",
      blue: "#2563eb",
      magenta: "#9333ea",
      cyan: "#0891b2",
      white: "#f4f4f5",
    },
  },
  {
    id: "anthropic-warm",
    name: "Warm Charcoal",
    appearance: "dark",
    vars: {
      "--bg": "#141413",
      "--bg-sidebar": "#191917",
      "--bg-elevated": "#1d1d1a",
      "--bg-surface": "#242420",
      "--bg-hover": "#2c2c27",
      "--bg-active": "#34342e",
      "--border": "rgba(245, 240, 230, 0.08)",
      "--border-strong": "rgba(245, 240, 230, 0.15)",
      "--border-focus": "rgba(217, 119, 87, 0.55)",
      "--text": "#f3f1ea",
      "--text-secondary": "#d8d5cc",
      "--text-muted": "#a4a196",
      "--text-dim": "#757268",
      "--accent": "#d97757",
      "--accent-fg": "#141413",
      "--code-bg": "#10100e",
    },
    terminal: {
      background: "#11110f",
      foreground: "#eceae2",
      cursor: "#d97757",
      selectionBackground: "rgba(217, 119, 87, 0.28)",
      black: "#1c1c19",
      red: "#f87171",
      green: "#4ade80",
      yellow: "#fbbf24",
      blue: "#60a5fa",
      magenta: "#c084fc",
      cyan: "#22d3ee",
      white: "#ecebe6",
    },
  },
  {
    id: "midnight",
    name: "Midnight Slate",
    appearance: "dark",
    vars: {
      "--bg": "#090d16",
      "--bg-sidebar": "#0d1321",
      "--bg-elevated": "#11192b",
      "--bg-surface": "#18233a",
      "--bg-hover": "#1f2d4a",
      "--bg-active": "#27385c",
      "--border": "rgba(148, 163, 184, 0.11)",
      "--border-strong": "rgba(148, 163, 184, 0.2)",
      "--border-focus": "rgba(56, 189, 248, 0.5)",
      "--text": "#f1f5f9",
      "--text-secondary": "#cbd5e1",
      "--text-muted": "#94a3b8",
      "--text-dim": "#64748b",
      "--accent": "#38bdf8",
      "--accent-fg": "#082f49",
      "--code-bg": "#070b13",
    },
    terminal: {
      background: "#090d16",
      foreground: "#e2e8f0",
      cursor: "#38bdf8",
      selectionBackground: "rgba(56, 189, 248, 0.24)",
      black: "#0f172a",
      red: "#f87171",
      green: "#4ade80",
      yellow: "#fbbf24",
      blue: "#38bdf8",
      magenta: "#c084fc",
      cyan: "#2dd4bf",
      white: "#f8fafc",
    },
  },
  {
    id: "catppuccin-mocha",
    name: "Catppuccin Mocha",
    appearance: "dark",
    vars: {
      "--bg": "#1e1e2e",
      "--bg-sidebar": "#181825",
      "--bg-elevated": "#232334",
      "--bg-surface": "#2b2b3d",
      "--bg-hover": "#313244",
      "--bg-active": "#3c3d52",
      "--border": "rgba(205, 214, 244, 0.08)",
      "--border-strong": "rgba(205, 214, 244, 0.15)",
      "--border-focus": "rgba(203, 166, 247, 0.55)",
      "--text": "#cdd6f4",
      "--text-secondary": "#bac2de",
      "--text-muted": "#a6adc8",
      "--text-dim": "#6c7086",
      "--accent": "#cba6f7",
      "--accent-fg": "#11111b",
      "--code-bg": "#161622",
    },
    terminal: {
      background: "#181825",
      foreground: "#cdd6f4",
      cursor: "#cba6f7",
      selectionBackground: "rgba(203, 166, 247, 0.25)",
      black: "#45475a",
      red: "#f38ba8",
      green: "#a6e3a1",
      yellow: "#f9e2af",
      blue: "#89b4fa",
      magenta: "#cba6f7",
      cyan: "#94e2d5",
      white: "#cdd6f4",
    },
  },
  {
    id: "tokyo-night",
    name: "Tokyo Night",
    appearance: "dark",
    vars: {
      "--bg": "#1a1b26",
      "--bg-sidebar": "#16161e",
      "--bg-elevated": "#1f2335",
      "--bg-surface": "#24283b",
      "--bg-hover": "#292e42",
      "--bg-active": "#333952",
      "--border": "rgba(192, 202, 245, 0.08)",
      "--border-strong": "rgba(192, 202, 245, 0.15)",
      "--border-focus": "rgba(122, 162, 247, 0.55)",
      "--text": "#c0caf5",
      "--text-secondary": "#a9b1d6",
      "--text-muted": "#7aa2f7",
      "--text-dim": "#565f89",
      "--accent": "#7aa2f7",
      "--accent-fg": "#15161e",
      "--code-bg": "#15161e",
    },
    terminal: {
      background: "#16161e",
      foreground: "#c0caf5",
      cursor: "#7aa2f7",
      selectionBackground: "rgba(122, 162, 247, 0.25)",
      black: "#15161e",
      red: "#f7768e",
      green: "#9ece6a",
      yellow: "#e0af68",
      blue: "#7aa2f7",
      magenta: "#bb9af7",
      cyan: "#7dcfff",
      white: "#c0caf5",
    },
  },
  {
    id: "nord",
    name: "Nord Frost",
    appearance: "dark",
    vars: {
      "--bg": "#242933",
      "--bg-sidebar": "#1f242d",
      "--bg-elevated": "#2b303c",
      "--bg-surface": "#323846",
      "--bg-hover": "#3b4252",
      "--bg-active": "#434c5e",
      "--border": "rgba(216, 222, 233, 0.08)",
      "--border-strong": "rgba(216, 222, 233, 0.16)",
      "--border-focus": "rgba(136, 192, 208, 0.55)",
      "--text": "#eceff4",
      "--text-secondary": "#d8dee9",
      "--text-muted": "#a3b1c6",
      "--text-dim": "#6e7c94",
      "--accent": "#88c0d0",
      "--accent-fg": "#242933",
      "--code-bg": "#1e222a",
    },
    terminal: {
      background: "#1f242d",
      foreground: "#eceff4",
      cursor: "#88c0d0",
      selectionBackground: "rgba(136, 192, 208, 0.24)",
      black: "#2e3440",
      red: "#bf616a",
      green: "#a3be8c",
      yellow: "#ebcb8b",
      blue: "#81a1c1",
      magenta: "#b48ead",
      cyan: "#88c0d0",
      white: "#eceff4",
    },
  },
];

const THEME_STORAGE_KEY = "t3code-browser:theme:v1";

export const DEFAULT_THEME_STATE: ThemeSettingsState = {
  themeId: "obsidian",
  appearance: "dark",
  customThemes: [],
  customCss: "",
};

export function loadThemeState(): ThemeSettingsState {
  try {
    const raw = localStorage.getItem(THEME_STORAGE_KEY);
    if (!raw) return DEFAULT_THEME_STATE;
    return { ...DEFAULT_THEME_STATE, ...JSON.parse(raw) };
  } catch {
    return DEFAULT_THEME_STATE;
  }
}

export function saveThemeState(state: ThemeSettingsState): void {
  localStorage.setItem(THEME_STORAGE_KEY, JSON.stringify(state));
}

export function resolveActiveTheme(state: ThemeSettingsState): T3ThemeDefinition {
  const all = [...BUILT_IN_THEMES, ...state.customThemes];

  if (state.appearance === "system" && typeof window !== "undefined") {
    const prefersLight = window.matchMedia?.("(prefers-color-scheme: light)")?.matches;
    const chosen = all.find((t) => t.id === state.themeId);
    if (chosen && chosen.appearance === (prefersLight ? "light" : "dark")) {
      return chosen;
    }
    return prefersLight
      ? BUILT_IN_THEMES.find((t) => t.id === "paper")!
      : BUILT_IN_THEMES[0];
  }

  const found = all.find((t) => t.id === state.themeId);
  if (found) return found;
  return state.appearance === "light"
    ? BUILT_IN_THEMES.find((t) => t.id === "paper")!
    : BUILT_IN_THEMES[0];
}

export function applyThemeToDocument(state: ThemeSettingsState): T3ThemeDefinition {
  const theme = resolveActiveTheme(state);
  const root = document.documentElement;
  root.classList.toggle("dark", theme.appearance === "dark");
  root.classList.toggle("light", theme.appearance === "light");
  root.dataset.theme = theme.id;

  for (const [k, v] of Object.entries(theme.vars)) {
    root.style.setProperty(k, v);
  }

  // Apply sanitized user custom CSS (disallowing @import for safety, matching T3 Code)
  const styleId = "t3-user-custom-css";
  let styleEl = document.getElementById(styleId) as HTMLStyleElement | null;
  const combinedCss = [theme.customCss || "", state.customCss || ""].filter(Boolean).join("\n");
  const safeCss = combinedCss.replace(/@import[^;]*;/gi, "/* @import blocked */");
  if (safeCss.trim()) {
    if (!styleEl) {
      styleEl = document.createElement("style");
      styleEl.id = styleId;
      document.head.appendChild(styleEl);
    }
    styleEl.textContent = safeCss;
  } else if (styleEl) {
    styleEl.remove();
  }

  return theme;
}

export function parseImportedThemeJson(raw: string): T3ThemeDefinition {
  const obj = JSON.parse(raw) as Partial<T3ThemeDefinition>;
  if (!obj || typeof obj !== "object" || !obj.name || !obj.vars) {
    throw new Error("Theme JSON must contain at least `name` and `vars` (CSS variable map).");
  }
  const base = obj.appearance === "light" ? BUILT_IN_THEMES[1] : BUILT_IN_THEMES[0];
  const id =
    (obj.id && String(obj.id).replace(/[^a-z0-9-_]/gi, "").toLowerCase()) ||
    `custom-${Date.now()}`;
  return {
    id,
    name: String(obj.name),
    appearance: obj.appearance === "light" ? "light" : "dark",
    vars: { ...base.vars, ...obj.vars },
    terminal: { ...base.terminal, ...(obj.terminal || {}) },
    customCss: typeof obj.customCss === "string" ? obj.customCss : undefined,
  };
}
