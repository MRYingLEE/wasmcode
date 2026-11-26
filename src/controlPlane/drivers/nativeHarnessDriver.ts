import { runAgentTurn } from "../../agent/agentLoop";
import type { DriverTurnParams, DriverTurnResult, ProviderDriver } from "./types";

/**
 * Fast zero-cold-start browser-native agent harness driver.
 * Runs the LLM loop directly in host JS (supports Demo Mode, Anthropic, OpenAI,
 * OpenRouter, and Ollama) and executes every tool inside the Wasm Linux sandbox.
 */
export class NativeHarnessDriver implements ProviderDriver {
  public readonly kind = "native-harness" as const;

  public async runTurn(params: DriverTurnParams): Promise<DriverTurnResult> {
    const { thread, userInput, sandbox, settings, signal, onMessageUpsert, onRequestApproval, onAllowSession } =
      params;

    const effectiveSettings = {
      ...settings,
      model: thread.model || settings.model,
      apiKey:
        settings.provider === "anthropic"
          ? settings.anthropicApiKey || settings.apiKey
          : settings.provider === "openai"
          ? settings.openaiApiKey || settings.apiKey
          : settings.apiKey,
    };

    const nextHistory = await runAgentTurn({
      userInput,
      history: thread.nativeHistory,
      sandbox,
      settings: effectiveSettings,
      signal,
      onMessageUpsert: (msg) =>
        onMessageUpsert({
          ...msg,
          driverLabel:
            effectiveSettings.provider === "demo"
              ? "browser-harness (demo)"
              : `browser-harness (${effectiveSettings.provider})`,
        }),
      onRequestApproval,
      onAllowSession,
    });

    return { nativeHistory: nextHistory };
  }
}
