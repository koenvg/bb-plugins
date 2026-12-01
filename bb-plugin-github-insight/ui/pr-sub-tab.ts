export type PrSubTab = "overview" | "files";

const selected = new Map<string, PrSubTab>();

export const rememberedSubTab = function rememberedSubTab(threadId: string): PrSubTab {
  return selected.get(threadId) ?? "overview";
};

export const rememberSubTab = function rememberSubTab(threadId: string, subTab: PrSubTab): void {
  selected.set(threadId, subTab);
};

export const forgetSubTabs = function forgetSubTabs(): void {
  selected.clear();
};
