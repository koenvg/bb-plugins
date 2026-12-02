import { expect } from "vitest";

// Check emitted instructions, not model compliance or a fixed prose template.
export const expectReportingRules = function expectReportingRules(text: string): void {
  const guidance = text.replaceAll(/\s+/gu, " ");
  expect(guidance).toMatch(/report useful outcomes in the linked work thread/iu);
  for (const outcome of [
    "review readiness",
    "completion",
    "failure",
    "blockers",
    "user decisions",
  ]) {
    expect(guidance, outcome).toContain(outcome);
  }
  expect(guidance).toMatch(/result/iu);
  expect(guidance).toContain("relevant checks");
  expect(guidance).toContain("material limits");
  expect(guidance).toContain("unrun/blocked checks");
  expect(guidance).toContain("explicit approval");
  expect(guidance).toContain("done/canceled");
  expect(guidance).toContain("evidence link");
  expect(guidance).toContain("reported/verified checks");
  expect(guidance).toMatch(/in_review.{0,40}review remains.{0,50}done only after all gates/iu);
  expect(guidance).not.toMatch(
    /meaningful milestones|40-80 words|up to three|parent refresh|tasks_report/iu,
  );
};

export const expectTaskLinkRules = function expectTaskLinkRules(text: string): void {
  const guidance = text.replaceAll(/\s+/gu, " ");
  expect(guidance, "retain links through work changes").toMatch(
    /keep task-to-thread links (?:through all work changes|when work completes, enters review, is handed off, is replaced, fails, or moves to other work)/iu,
  );
  expect(guidance, "explicit user removal request").toMatch(
    /detach only (?:on explicit user request|when the user explicitly requests removal of (?:that|the) task-to-thread link)/iu,
  );
  expect(guidance, "manual detach has no execution or status effect").toMatch(
    /detaching does not stop the thread or change (?:the task )?status/iu,
  );
  expect(guidance, "retained links grant no new authority").toMatch(
    /links grant no (?:new )?ownership or reporting authority/iu,
  );
  expect(guidance).not.toMatch(
    /work ends or is handed off, detach|detach a predecessor after handoff/iu,
  );
};
