import { describe, expect, it } from "vitest";
import { createReadCache } from "./read-cache";

const deferred = function deferred<T>() {
  const { promise, resolve } = Promise.withResolvers<T>();
  return { promise, resolve };
};

const cache = function cache() {
  const clock = { now: 0 };
  return { clock, reads: createReadCache<string>({ now: () => clock.now, sameData: Object.is }) };
};

describe("read cache", () => {
  it("keeps the newer read when an older read ends after it", async () => {
    const { reads } = cache();
    const older = deferred<string>();
    const olderRead = reads.fetch("pr", () => older.promise);
    await reads.fetch("pr", () => Promise.resolve("newer"));

    older.resolve("older");

    expect(await olderRead).toEqual({ changed: false, value: "newer" });
    expect(reads.peek("pr")).toBe("newer");
  });

  it("is fresh for a minute after a read", async () => {
    const { reads, clock } = cache();
    await reads.fetch("pr", () => Promise.resolve("a"));

    clock.now = 59_999;
    const freshBefore = reads.isFresh("pr");
    clock.now = 60_000;

    expect([freshBefore, reads.isFresh("pr")]).toEqual([true, false]);
  });

  it("shares a running read and starts a new one after it ends", async () => {
    const { reads } = cache();
    let count = 0;
    const read = () => Promise.resolve(`read ${(count += 1)}`);

    await Promise.all([reads.shared("pr", read), reads.shared("pr", read)]);
    await reads.shared("pr", read);

    expect(count).toBe(2);
  });

  it("forgets the least recently read PR after 30 PRs", async () => {
    const { reads } = cache();
    await Array.fromAsync(
      Array.from({ length: 31 }, (_, index) => index),
      (index) => reads.fetch(`pr-${index}`, () => Promise.resolve("data")),
    );

    expect([reads.peek("pr-0"), reads.peek("pr-1")]).toEqual([null, "data"]);
  });
});
