import type { PluginProviderDeclaration } from "@get-bb/plugin-sdk";
import { PI_NATIVE_ROOTS_DECLARATION } from "./native-roots.js";

import { VIEW_KIND, viewSchema } from "./subagents-contract.js";

export const piProviderDeclaration = function piProviderDeclaration(): PluginProviderDeclaration {
  return {
    capabilities: {
      fork: "checkpoint",
      permissionModes: ["full"],
      reasoningLevels: ["none", "low", "medium", "high", "xhigh", "max"],
      supportsManualCompaction: true,
      supportsNativeUserQuestion: false,
      supportsServiceTier: true,
      supportsThreadArchive: false,
      supportsThreadRename: false,
    },
    displayName: "Pi with subagents",
    env: { passthrough: ["BB_PI_BRIDGE_COMMAND", "BB_PI_BRIDGE_ARGS"] },
    extensionKinds: { [VIEW_KIND]: { state: viewSchema } },
    icon: "./icons/pi.svg",
    id: "pi-subagents",
    maintenance: { health: true, installation: true, usage: false },
    reasoningLevels: [
      { id: "none", label: "None" },
      { id: "low", label: "Low" },
      { id: "medium", label: "Medium" },
      { id: "high", label: "High" },
      { id: "xhigh", label: "Extra High" },
      { id: "max", label: "Max" },
    ],
    serviceTiers: [
      { id: "default", label: "Default" },
      { id: "fast", label: "Fast" },
    ],
    strings: {
      expiredHint: "Your Pi session expired. Run `pi`, then reload.",
      iconTint: { dark: "#6D5DFB", light: "#6D5DFB" },
      installUrl: "https://pi.dev",
      signInHint: "Run `pi` on the machine to sign in.",
    },
    ...PI_NATIVE_ROOTS_DECLARATION,
    composerActions: [],
  };
};
