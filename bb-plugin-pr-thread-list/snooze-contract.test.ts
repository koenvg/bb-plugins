import { describe, expect, it } from "vitest";
import { rpcContract } from "./contract";

describe("snooze snapshot contract", () => {
  const schema = rpcContract.listSnoozes.output;
  it("requires membership alongside deadlines", () => {
    expect(schema.safeParse({ snoozes: { parent: 10 } }).success).toBe(false);
    expect(schema.safeParse({ groups: {}, snoozes: { parent: 10 } }).success).toBe(false);
    expect(schema.safeParse({ groups: { parent: "group" }, snoozes: {} }).success).toBe(false);
    expect(schema.safeParse({ groups: { parent: "group" }, snoozes: { parent: 10 } }).success).toBe(
      true,
    );
  });
  it("rejects a group with inconsistent deadlines", () => {
    expect(
      schema.safeParse({ groups: { child: "g", parent: "g" }, snoozes: { child: 20, parent: 10 } })
        .success,
    ).toBe(false);
  });
  it("keeps the existing mutation inputs", () => {
    expect(rpcContract.snooze.input.parse({ threadId: "parent", wakeAt: 10 })).toEqual({
      threadId: "parent",
      wakeAt: 10,
    });
    expect(rpcContract.wake.input.parse({ threadId: "child" })).toEqual({ threadId: "child" });
  });
});
