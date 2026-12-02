import { z } from "zod";
import type { QuotaStatus } from "./contract.js";

export type QuotaProvider = "codex" | "antigravity";

export const quotaProviderSchema = z.enum(["codex", "antigravity"]);

export const PROVIDER_ORDER: readonly QuotaProvider[] = ["codex", "antigravity"];

export interface ProviderMeta {
  readonly badgeCode: string;
  readonly dotColor: string;
  readonly id: QuotaProvider;
  readonly name: string;
  readonly reasonText: Partial<Record<QuotaStatus["reason"], string | null>>;
  readonly sourceCaption: string;
  readonly supportsAccountActivity: boolean;
  readonly supportsBankedResets: boolean;
  readonly supportsCredits: boolean;
  readonly usageUrl: string | null;
}

export const PROVIDER_META: Record<QuotaProvider, ProviderMeta> = {
  antigravity: {
    badgeCode: "G",
    dotColor: "light-dark(#109876, #3dd6a8)",
    id: "antigravity",
    name: "Antigravity",
    reasonText: {
      "auth-required": "Antigravity sign-in required",
      network: "Antigravity refresh failed",
      "runtime-unavailable": "Antigravity CLI not found",
      service: "Antigravity service unavailable",
      unsupported: "Antigravity response unsupported",
    },
    sourceCaption: "Google Antigravity",
    supportsAccountActivity: false,
    supportsBankedResets: false,
    supportsCredits: false,
    usageUrl: null,
  },
  codex: {
    badgeCode: "C",
    dotColor: "light-dark(#3b6df0, #6ea0ff)",
    id: "codex",
    name: "Codex",
    reasonText: {},
    sourceCaption: "Pi Codex",
    supportsAccountActivity: true,
    supportsBankedResets: true,
    supportsCredits: true,
    usageUrl: "https://chatgpt.com/settings/usage?tab=overview",
  },
};
