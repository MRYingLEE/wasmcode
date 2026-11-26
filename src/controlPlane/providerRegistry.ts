import type { DriverKind } from "./contracts";
import { ClaudeCliDriver } from "./drivers/claudeCliDriver";
import { CodexCliDriver } from "./drivers/codexCliDriver";
import { NativeHarnessDriver } from "./drivers/nativeHarnessDriver";
import type { ProviderDriver } from "./drivers/types";

const registry: Record<DriverKind, ProviderDriver> = {
  "claude-cli": new ClaudeCliDriver(),
  "codex-cli": new CodexCliDriver(),
  "native-harness": new NativeHarnessDriver(),
};

export function getProviderDriver(kind: DriverKind): ProviderDriver {
  return registry[kind];
}
