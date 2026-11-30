import { definePluginApp } from "@get-bb/plugin-sdk/app";
import { GITHUB_COMMANDS } from "./ui/commands";
import { ComposerBanner, ComposerPrController, usePrSummaryVisible } from "./ui/composer-banner";
import { PrRailBadge } from "./ui/pr-rail-badge";
import { usePrSidebarBadge } from "./ui/pr-sidebar-badge";
import { PrPanel } from "./ui/pr-panel";
import { PullRequestsPanel } from "./ui/pull-requests-panel";
import { PANEL_PATH } from "./ui/pull-requests-routes";

export default definePluginApp((app) => {
  app.slots.navPanel({
    component: PullRequestsPanel,
    experimental_useBadge: usePrSidebarBadge,
    icon: "GitPullRequest",
    id: "pull-requests",
    path: PANEL_PATH,
    title: "Pull Requests",
  });
  app.slots.experimental_appOverlay({ component: PrRailBadge, id: "pr-rail-badge" });
  app.slots.experimental_tab({
    availability: "action",
    component: PrPanel,
    context: { kind: "thread" },
    icon: "GitPullRequest",
    id: "pr",
    layout: "flush",
    title: "PR",
  });
  app.composer.customize({
    banners: [{ chrome: "bare", component: ComposerPrController, id: "pr-controller" }],
    id: "pr-insight",
    scopes: ["thread"],
  });
  app.slots.experimental_threadContextSegment({
    group: "2_pullRequest",
    id: "pr-insight",
    summary: ComposerBanner,
    title: "GitHub Insight",
    useVisible: usePrSummaryVisible,
  });
  for (const command of GITHUB_COMMANDS) {
    app.commands.register(command);
  }
});
