import type { PluginCommandContext, PluginCommandRegistration } from "@get-bb/plugin-sdk/app";
import { postIntent } from "./command-intents";
import type { CommandTab, IntentOf } from "./command-intents";
import { canMerge, hasPr } from "./pr-availability";

type ThreadCheck = (threadId: string) => boolean;

const availableWhen = function availableWhen(check: ThreadCheck) {
  return (context: PluginCommandContext) => context.threadId !== null && check(context.threadId);
};

type PostedIntent = { [Tab in CommandTab]: { tab: Tab; intent: IntentOf<Tab> } }[CommandTab];

const SHOW_OVERVIEW = { intent: "show-overview", tab: "pr" } as const;
const SHOW_FILES = { intent: "show-files", tab: "pr" } as const;

const prTabCommand = function prTabCommand(
  id: string,
  title: string,
  ...intents: PostedIntent[]
): PluginCommandRegistration {
  return {
    id,
    isAvailable: availableWhen(hasPr),
    run: (context) => {
      const { threadId } = context;
      if (
        threadId === null ||
        !context.experimental_panel.openTab({
          tab: { availability: "action", context: { kind: "thread" }, id: "pr" },
        })
      ) {
        return;
      }
      for (const { tab, intent } of intents) {
        postIntent(threadId, tab, intent);
      }
    },
    title,
  };
};

export const GITHUB_COMMANDS: readonly PluginCommandRegistration[] = [
  {
    id: "merge-pr",
    isAvailable: availableWhen(canMerge),
    run: ({ threadId }) => {
      if (threadId !== null) {
        postIntent(threadId, "merge", "merge");
      }
    },
    title: "GitHub: Merge PR",
  },
  prTabCommand("open-pr-tab", "GitHub: Open PR tab", SHOW_OVERVIEW),
  prTabCommand("open-pr-files", "GitHub: Open PR files", SHOW_FILES),
  prTabCommand("submit-review", "GitHub: Submit review", SHOW_FILES, {
    intent: "submit",
    tab: "files",
  }),
  prTabCommand("next-comment", "GitHub: Next comment", SHOW_FILES, {
    intent: "next-comment",
    tab: "files",
  }),
  prTabCommand("previous-comment", "GitHub: Previous comment", SHOW_FILES, {
    intent: "previous-comment",
    tab: "files",
  }),
  prTabCommand("refresh-pr", "GitHub: Refresh PR", SHOW_OVERVIEW, {
    intent: "refresh",
    tab: "overview",
  }),
  prTabCommand("open-pr-on-github", "GitHub: Open PR on GitHub", {
    intent: "open-on-github",
    tab: "overview",
  }),
];
