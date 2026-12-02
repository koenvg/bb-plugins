import { fail as missingValue } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

it("publishes normal-chat line height for prose outside conditional styles", () => {
  const css = readFileSync(new URL("subagents.css", import.meta.url), "utf-8");
  const [unconditional] = css.split(/@(?:media|container|supports)\b/u, 1);
  expect(unconditional).toMatch(
    /\.pi-subagents \.pi-subagents-prose\s*\{[^}]*\bline-height:\s*1\.65\s*;/u,
  );
});

it("fills the overview and stretches equal-height tabs without a scrollbar gutter", () => {
  const css = readFileSync(new URL("subagents.css", import.meta.url), "utf-8");
  expect(css).toMatch(/\.pi-subagents\s*\{[^}]*min-height:\s*0/u);
  expect(css).toMatch(/\.pi-subagents\s*\{[^}]*overflow:\s*auto/u);
  expect(css).toMatch(/\.pi-subagents \.pi-subagents-panels\s*\{[^}]*flex:\s*1\s+0\s+200px/u);
  expect(css).toMatch(/\.pi-subagents-tabpanel\s*\{[^}]*min-height:\s*0/u);
  expect(css).toMatch(
    /\.pi-subagents-overview nav\s*\{[^}]*flex:\s*1;[^}]*min-height:\s*0;[^}]*overflow:\s*auto/u,
  );
  expect(css).not.toContain("max-height: 8rem");
  expect(css).toMatch(/\.pi-subagents-tablist\s*\{[^}]*align-items:\s*stretch/u);
  expect(css).toMatch(/\.pi-subagents-tab-slot\s*\{[^}]*align-items:\s*stretch/u);
  expect(css).toMatch(
    /\.pi-subagents-open-tabs\s*\{[^}]*align-items:\s*stretch;[^}]*overflow-x:\s*auto;[^}]*scrollbar-width:\s*none;[^}]*scrollbar-gutter:\s*auto/u,
  );
  expect(css).toMatch(/\.pi-subagents-open-tabs::-webkit-scrollbar\s*\{[^}]*display:\s*none/u);
  expect(css).toMatch(/\.pi-subagents \[hidden\]\s*\{[^}]*display:\s*none\s*!important/u);
  expect(css).toMatch(/\.pi-subagents-identity\s*\{[^}]*flex-shrink:\s*0/u);
  expect(css).toMatch(/\.pi-subagents-transcript\s*\{[^}]*flex:\s*1\s+1\s+0/u);
  expect(css).toMatch(/\.pi-subagents-transcript\s*\{[^}]*min-height:\s*200px/u);
  expect(css).toMatch(/\.pi-subagents-transcript\s*\{[^}]*contain:\s*size/u);
  expect(css).not.toMatch(/(?:^|[;{])\s*height:\s*200px/u);
  expect(css).toMatch(
    /\.pi-subagents \.pi-subagents-purpose\s*\{[^}]*text-overflow:\s*ellipsis;[^}]*white-space:\s*nowrap/u,
  );
  expect(css).not.toContain("-webkit-line-clamp");
  expect(css).toMatch(/\.pi-subagents\s*\{[^}]*container-type:\s*inline-size/u);
  expect(css).toContain("@container (max-width: 480px)");
  expect(css).toMatch(
    /\.pi-subagents \.pi-subagents-row\s*\{[^}]*display:\s*grid;[^}]*min-height:\s*68px/u,
  );
  expect(css).not.toMatch(/\.pi-subagents nav button/u);
  expect(css).toMatch(/\.pi-subagents-row-meta\s*\{[^}]*flex-wrap:\s*wrap/u);
  expect(css).toMatch(/\.pi-subagents-tab-label\s*\{[^}]*white-space:\s*nowrap/u);
  const coarse =
    (css.split("@media (pointer: coarse)")[1] ?? missingValue("Expected a non-null value")).split(
      "@media",
    )[0] ?? missingValue("Expected a non-null value");
  expect(coarse).toMatch(/\.pi-subagents \[role="tab"\][^{]*\{[^}]*min-height:\s*44px/u);
  expect(coarse).toContain("min-width: 44px");
  const reduced =
    css.split("@media (prefers-reduced-motion: reduce)")[1] ??
    missingValue("Expected a non-null value");
  expect(reduced).toContain(".pi-subagents button,");
  expect(reduced).toContain(".pi-subagents summary::before,");
  expect(reduced).toContain(".pi-subagents *::before");
  expect(reduced).toContain("transition: none");
  expect(css).not.toMatch(/transition:\s*(?:all|height|width)/u);
  expect(css).not.toContain("@keyframes");
});

it("uses host color roles for interaction without coloring conversation prose", () => {
  const css = readFileSync(new URL("subagents.css", import.meta.url), "utf-8");
  expect(css).toContain("--pi-subagents-accent: var(--timeline-accent, var(--ring))");
  expect(css).toContain("outline: 2px solid var(--pi-subagents-accent)");
  expect(css).toMatch(
    /\.pi-subagents-tab-slot\[data-selected="true"\]\s*\{[^}]*color-mix\(in oklab, var\(--pi-subagents-accent\) 10%, var\(--card\)\)/u,
  );
  expect(css).toMatch(
    /\.pi-subagents-conversation-heading button:not\(:disabled\)\s*\{[^}]*color: var\(--pi-subagents-accent-ink\)/u,
  );
  expect(css).not.toMatch(/\.pi-subagents-prose\s*\{[^}]*color:/u);
});

it("colors only known execution states and retains semantic token fallbacks", () => {
  const css = readFileSync(new URL("subagents.css", import.meta.url), "utf-8");
  expect(css).toMatch(
    /\.pi-subagents-state\[data-state="complete"\]\s*\{[^}]*var\(--success, var\(--foreground\)\)/u,
  );
  expect(css).toMatch(
    /\.pi-subagents-state\[data-state="queued"\],[\s\S]*?\.pi-subagents-state\[data-state="running"\],[\s\S]*?\.pi-subagents-state\[data-state="paused"\]\s*\{[^}]*var\(--attention, var\(--muted-foreground\)\)/u,
  );
  expect(css).toMatch(
    /\.pi-subagents-state\[data-state="partial"\]\s*\{[^}]*var\(--warning-text, var\(--muted-foreground\)\)/u,
  );
  for (const state of ["unknown", "detached", "stopped"]) {
    expect(css).not.toContain(`.pi-subagents-state[data-state="${state}"]`);
  }
});
