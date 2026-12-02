import type { PluginComposerThreadRowStatus } from "@get-bb/plugin-sdk/app";
import { describe, expect, it } from "vitest";
import { createRowStatusBridge } from "./row-status-bridge";

interface RecordedCall {
  readonly status: PluginComposerThreadRowStatus | null;
  readonly threadId: string;
}

const createRecorder = () => {
  const calls: RecordedCall[] = [];
  const setter = (threadId: string, status: PluginComposerThreadRowStatus | null) => {
    calls.push({ status, threadId });
  };
  return { calls, setter };
};

const runningOne: PluginComposerThreadRowStatus = {
  icon: "Bot",
  label: "1 hidden subthread running",
  tone: "running",
};

const runningTwo: PluginComposerThreadRowStatus = {
  icon: "Bot",
  label: "2 hidden subthreads running",
  tone: "running",
};

describe("createRowStatusBridge", () => {
  it("replays desired statuses when the setter attaches after update", () => {
    const bridge = createRowStatusBridge();
    bridge.update(new Map([["thr_parent01", runningOne]]));

    const recorder = createRecorder();
    const dispose = bridge.attachSetter(recorder.setter);

    expect(recorder.calls).toEqual([{ status: runningOne, threadId: "thr_parent01" }]);

    dispose();
  });

  it("diffs updates without redundant calls and clears with null once statuses clear", () => {
    const bridge = createRowStatusBridge();
    const recorder = createRecorder();
    const dispose = bridge.attachSetter(recorder.setter);

    bridge.update(new Map([["thr_parent01", runningOne]]));
    bridge.update(new Map([["thr_parent01", { ...runningOne }]]));
    bridge.update(new Map([["thr_parent01", runningTwo]]));
    bridge.update(new Map());

    expect(recorder.calls).toEqual([
      { status: runningOne, threadId: "thr_parent01" },
      { status: runningTwo, threadId: "thr_parent01" },
      { status: null, threadId: "thr_parent01" },
    ]);

    dispose();
  });

  it("clears all applied statuses idempotently on dispose and on empty update", () => {
    const bridge = createRowStatusBridge();
    const recorder = createRecorder();
    const dispose = bridge.attachSetter(recorder.setter);

    bridge.update(
      new Map([
        ["thr_parent0a", runningOne],
        ["thr_parent0b", runningOne],
      ]),
    );

    recorder.calls.length = 0;
    dispose();
    dispose();

    expect(recorder.calls).toEqual([
      { status: null, threadId: "thr_parent0a" },
      { status: null, threadId: "thr_parent0b" },
    ]);

    const secondRecorder = createRecorder();
    const disposeSecond = bridge.attachSetter(secondRecorder.setter);
    expect(secondRecorder.calls).toEqual([
      { status: runningOne, threadId: "thr_parent0a" },
      { status: runningOne, threadId: "thr_parent0b" },
    ]);

    secondRecorder.calls.length = 0;
    bridge.update(new Map());
    expect(secondRecorder.calls).toEqual([
      { status: null, threadId: "thr_parent0a" },
      { status: null, threadId: "thr_parent0b" },
    ]);

    disposeSecond();
  });
});
