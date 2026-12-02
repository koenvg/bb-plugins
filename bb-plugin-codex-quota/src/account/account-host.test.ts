import { setTimeout } from "node:timers/promises";
import { expect, it } from "vitest";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import { createQuotaHostEntry } from "../plugin/host.js";

it.each(["auth", "quota"])(
  "settles a quota read on disposal during a noncooperative %s call",
  async (phase) => {
    let release!: () => void;
    let entered!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const harness = experimental_createHostEntryHarness(
      createQuotaHostEntry({
        auth: async () => {
          if (phase === "auth") {
            entered();
            await held;
          }
          return { identity: "private-identity", status: "ok", token: "private-token" };
        },
        read: async () => {
          entered();
          await held;
          return { snapshot: null, status: "service" };
        },
      }),
    );
    const pending = harness.experimental_call("quota", {});
    await started;
    await harness.experimental_dispose();
    const deadline = new AbortController();
    try {
      const result = await Promise.race([
        pending,
        setTimeout(50, "still waiting", { signal: deadline.signal }),
      ]);
      expect(result).toEqual({ reason: "selection-changed", snapshot: null, state: "unavailable" });
    } finally {
      deadline.abort();
      release();
      await pending;
    }
  },
);
