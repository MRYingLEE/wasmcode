import type { AgentSettings, ProviderKind } from "../types";

export const DEFAULT_PROVIDER_BASE_URLS: Record<Exclude<ProviderKind, "demo">, string> = {
  anthropic: "https://api.anthropic.com",
  openai: "https://api.openai.com/v1",
  openrouter: "https://openrouter.ai/api/v1",
  custom: "http://localhost:11434/v1",
};

export interface ResolvedCredential {
  apiKey: string;
  baseUrl: string;
  allowKeyless: boolean;
  source: "dedicated" | "provider";
}

function cleanUrl(url: string): string {
  return url.trim().replace(/\/+$/, "");
}

/**
 * Resolve the (apiKey, baseUrl) pair for Anthropic calls (Claude CLI bridge,
 * Claude model discovery, and Anthropic direct harness).
 *
 * Invariant: the dedicated `anthropicApiKey` ONLY pairs with `api.anthropic.com`
 * (or `settings.baseUrl` when `settings.provider === "anthropic"`). It never pairs
 * with another provider's `baseUrl`, and another provider's `apiKey` never flows here.
 */
export function resolveAnthropicCredential(settings: AgentSettings): ResolvedCredential | null {
  const dedicated = settings.anthropicApiKey.trim();
  if (dedicated) {
    const baseUrl =
      settings.provider === "anthropic" && settings.baseUrl.trim()
        ? cleanUrl(settings.baseUrl)
        : DEFAULT_PROVIDER_BASE_URLS.anthropic;
    return {
      apiKey: dedicated,
      baseUrl,
      allowKeyless: false,
      source: "dedicated",
    };
  }

  if (settings.provider === "anthropic") {
    const key = settings.apiKey.trim();
    if (key) {
      return {
        apiKey: key,
        baseUrl: cleanUrl(settings.baseUrl) || DEFAULT_PROVIDER_BASE_URLS.anthropic,
        allowKeyless: false,
        source: "provider",
      };
    }
  }

  return null;
}

/**
 * Resolve the (apiKey, baseUrl) pair for the `/openai` host bridge and Codex CLI.
 *
 * Invariant:
 * - Dedicated `openaiApiKey` ONLY pairs with `https://api.openai.com/v1` (or
 *   `settings.baseUrl` when `settings.provider === "openai"`). It is NEVER sent
 *   to OpenRouter or a custom baseUrl.
 * - Generic `settings.apiKey` ONLY pairs with the baseUrl belonging to its own
 *   `settings.provider` (defaulting OpenRouter to `https://openrouter.ai/api/v1`,
 *   OpenAI to `https://api.openai.com/v1`, Custom to `http://localhost:11434/v1`).
 * - Keyless access is permitted ONLY when `settings.provider === "custom"` with an
 *   explicit `settings.baseUrl` (e.g. local Ollama / LM Studio).
 */
export function resolveOpenAiBridgeCredential(settings: AgentSettings): ResolvedCredential | null {
  const dedicated = settings.openaiApiKey.trim();
  if (dedicated) {
    const baseUrl =
      settings.provider === "openai" && settings.baseUrl.trim()
        ? cleanUrl(settings.baseUrl)
        : DEFAULT_PROVIDER_BASE_URLS.openai;
    return {
      apiKey: dedicated,
      baseUrl,
      allowKeyless: false,
      source: "dedicated",
    };
  }

  if (settings.provider === "openai") {
    const key = settings.apiKey.trim();
    if (key) {
      return {
        apiKey: key,
        baseUrl: cleanUrl(settings.baseUrl) || DEFAULT_PROVIDER_BASE_URLS.openai,
        allowKeyless: false,
        source: "provider",
      };
    }
    return null;
  }

  if (settings.provider === "openrouter") {
    const key = settings.apiKey.trim();
    if (key) {
      return {
        apiKey: key,
        baseUrl: cleanUrl(settings.baseUrl) || DEFAULT_PROVIDER_BASE_URLS.openrouter,
        allowKeyless: false,
        source: "provider",
      };
    }
    return null;
  }

  if (settings.provider === "custom") {
    const key = settings.apiKey.trim();
    const explicitBase = cleanUrl(settings.baseUrl);
    if (key || explicitBase) {
      return {
        apiKey: key,
        baseUrl: explicitBase || DEFAULT_PROVIDER_BASE_URLS.custom,
        allowKeyless: Boolean(explicitBase),
        source: "provider",
      };
    }
    return null;
  }

  return null;
}

/**
 * Resolve the (apiKey, baseUrl) pair for the Browser Harness provider selected
 * in `settings.provider` (`anthropic` | `openai` | `openrouter` | `custom`).
 *
 * Unlike `resolveOpenAiBridgeCredential`, when `settings.provider` is `"openrouter"`
 * or `"custom"`, this uses ONLY the provider's own `settings.apiKey` and baseUrl
 * (never `openaiApiKey`).
 */
export function resolveNativeHarnessCredential(settings: AgentSettings): ResolvedCredential | null {
  if (settings.provider === "demo") return null;

  if (settings.provider === "anthropic") {
    return resolveAnthropicCredential(settings);
  }

  if (settings.provider === "openai") {
    const dedicated = settings.openaiApiKey.trim();
    const key = dedicated || settings.apiKey.trim();
    if (!key) return null;
    return {
      apiKey: key,
      baseUrl: cleanUrl(settings.baseUrl) || DEFAULT_PROVIDER_BASE_URLS.openai,
      allowKeyless: false,
      source: dedicated ? "dedicated" : "provider",
    };
  }

  if (settings.provider === "openrouter") {
    const key = settings.apiKey.trim();
    if (!key) return null;
    return {
      apiKey: key,
      baseUrl: cleanUrl(settings.baseUrl) || DEFAULT_PROVIDER_BASE_URLS.openrouter,
      allowKeyless: false,
      source: "provider",
    };
  }

  // settings.provider === "custom"
  const key = settings.apiKey.trim();
  const baseUrl = cleanUrl(settings.baseUrl) || DEFAULT_PROVIDER_BASE_URLS.custom;
  return {
    apiKey: key,
    baseUrl,
    allowKeyless: true,
    source: "provider",
  };
}
