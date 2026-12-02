import { expect, it } from "vitest";
import { boundedJson, parseStatusReceipt } from "./protocol.js";

const file = "/owned/session.jsonl";
const receipt = function receipt() {
  return {
    ping: {
      capabilities: {
        asyncStatusSnapshot: { kind: "pi-subagents.async-status-snapshot", version: 1 },
        status: true,
        statusProjection: { targeted: "executor", untargeted: "in-memory-when-ready", version: 1 },
      },
      methods: ["ping", "status"],
      session: { sessionFile: file, sessionId: "owned" },
      version: 1,
    },
    sessionFile: file,
    sessionId: "owned",
    status: {
      asyncSnapshot: {
        caps: {
          maxChildrenPerNode: 8,
          maxDepth: 3,
          maxRuns: 20,
          maxSerializedBytes: 32_768,
          maxStringLength: 160,
        },
        generatedAt: 1,
        kind: "pi-subagents.async-status-snapshot",
        omitted: { byteLimitExceeded: false, children: 0, runs: 0 },
        runs: [{ id: "owned-run", kind: "subagent", label: "reviewer", state: "running" }],
        version: 1,
      },
    },
  };
};
it("rejects oversized and deep unknown fields before accepting a supported schema", () => {
  expect(parseStatusReceipt(receipt(), file)).toBeDefined();
  expect(parseStatusReceipt({ ...receipt(), extra: "x".repeat(128 * 1024) }, file)).toBeUndefined();
  const r = receipt();
  expect(
    parseStatusReceipt(
      { ...r, status: { asyncSnapshot: { ...r.status.asyncSnapshot, extra: "x".repeat(32_768) } } },
      file,
    ),
  ).toBeUndefined();
  let deep: unknown = 0;
  for (let i = 0; i < 30; i += 1) {
    deep = { child: deep };
  }
  expect(parseStatusReceipt({ ...receipt(), extra: deep }, file)).toBeUndefined();
  const cyclic: { child?: unknown } = {};
  cyclic.child = cyclic;
  expect(boundedJson(cyclic, 100)).toBe(false);
});
it("rejects row/count limits, unknown execution states, and truncated identities", () => {
  for (const change of [
    {
      runs: Array.from({ length: 21 }, (_, i) => ({
        id: `run-${i}`,
        kind: "subagent",
        label: "reviewer",
        state: "running",
      })),
    },
    { runs: [{ id: "run…", kind: "subagent", label: "reviewer", state: "complete" }] },
    { runs: [{ id: "run", kind: "subagent", label: "reviewer", state: "future-terminal" }] },
    {
      runs: [
        {
          children: Array.from({ length: 9 }, (_, i) => ({
            id: `child-${i}`,
            kind: "subagent",
            label: "child",
            state: "running",
          })),
          id: "run",
          kind: "subagent",
          label: "reviewer",
          state: "complete",
        },
      ],
    },
  ]) {
    const r = receipt();
    expect(
      parseStatusReceipt(
        { ...r, status: { asyncSnapshot: { ...r.status.asyncSnapshot, ...change } } },
        file,
      ),
    ).toBeUndefined();
  }
});
it.each(["step", "host-step"])(
  "accepts parent-scoped %s IDs but rejects duplicate siblings and canonical runs",
  (kind) => {
    const r = receipt();
    const step = (children: unknown[] = []) => ({
      children,
      id: "step:0",
      kind,
      label: "step",
      state: "complete",
    });
    const nested = {
      children: [step()],
      id: "nested",
      kind: "subagent",
      label: "nested",
      state: "running",
    };
    const parse = (children: unknown[]) =>
      parseStatusReceipt(
        {
          ...r,
          status: {
            asyncSnapshot: {
              ...r.status.asyncSnapshot,
              runs: [{ ...r.status.asyncSnapshot.runs[0], children }],
            },
          },
        },
        file,
      );
    expect(parse([step([nested])])).toBeDefined();
    expect(parse([step(), step()])).toBeUndefined();
    expect(
      parse([
        { ...nested, children: [] },
        { ...nested, children: [] },
      ]),
    ).toBeUndefined();
    expect(
      parse([
        step([{ ...nested, children: [] }]),
        { ...step([{ ...nested, children: [] }]), id: "step:1" },
      ]),
    ).toBeUndefined();
  },
);
it("requires both session identities, preflight capabilities, and the current generation's bound ID", () => {
  const r = receipt();
  expect(parseStatusReceipt(r, file, "replacement-session")).toBeUndefined();
  expect(
    parseStatusReceipt(
      { ...r, ping: { ...r.ping, session: { ...r.ping.session, sessionId: "foreign" } } },
      file,
    ),
  ).toBeUndefined();
  expect(
    parseStatusReceipt({ ...r, ping: { ...r.ping, capabilities: { status: true } } }, file),
  ).toBeUndefined();
});
