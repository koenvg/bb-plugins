import { afterEach, beforeEach, expect, it } from "vitest";
import { FULL_PERMISSION_OPTIONS, startFakePiBridge } from "./test-support.js";
import type { FakePiBridgeHarness } from "./test-support.js";

const THREAD_ID = "thr_compactnoop";

let harness: FakePiBridgeHarness;

beforeEach(async () => {
  harness = await startFakePiBridge({
    initialize: true,
    prefix: "bb-pi-compaction-",
  });
});

afterEach(async () => {
  await harness.teardown();
});

it("reports a refused manual compaction as skipped, after the compaction_end delivery", async () => {
  await harness.request(2, "thread/start", {
    cwd: harness.workspaceDir,
    instructionMode: "append",
    options: FULL_PERMISSION_OPTIONS,
    threadId: THREAD_ID,
  });
  await harness.request(3, "turn/start", {
    clientRequestId: "creq_cmpctnpabc",
    input: [
      {
        mentions: [
          {
            end: 8,
            resource: {
              argumentHint: null,
              kind: "command",
              label: "compact",
              name: "compact",
              origin: "builtin",
              source: "command",
              trigger: "/",
            },
            start: 0,
          },
        ],
        text: "/compact",
        type: "text",
      },
    ],
    options: FULL_PERMISSION_OPTIONS,
    providerThreadId: THREAD_ID,
    threadId: THREAD_ID,
  });
  await harness.waitFor(
    () => harness.deltasOf(THREAD_ID).filter((d) => d.kind === "turn.boundary").length >= 2,
    "both turn boundaries",
  );

  const kinds = harness
    .deltasOf(THREAD_ID)
    .map((d) =>
      d.kind === "turn.boundary" ? `turn.boundary:${String(d.status)}` : String(d.kind),
    );
  const warning = harness.deltasOf(THREAD_ID).find((d) => d.kind === "provider.warning");
  expect(warning).toMatchObject({ category: "compaction-skipped" });
  expect(kinds.indexOf("provider.warning")).toBeLessThan(kinds.indexOf("turn.boundary:completed"));
  expect(kinds.filter((k) => k.startsWith("turn.boundary"))).toEqual([
    "turn.boundary:completed",
    "turn.boundary:completed",
  ]);
}, 30_000);
