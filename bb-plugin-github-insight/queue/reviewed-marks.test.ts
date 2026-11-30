import { describe, expect, it } from "vitest";
import { createReviewedMarks } from "./reviewed-marks";

const fakeKv = function fakeKv(entries = new Map<string, unknown>()) {
  return {
    delete: (key: string) =>
      Promise.try(() => {
        entries.delete(key);
      }),
    entries,
    get: <T>(key: string) => Promise.try(() => entries.get(key) as T | undefined),
    list: (prefix: string) =>
      Promise.try(() => [...entries.keys()].filter((key) => key.startsWith(prefix))),
    set: (key: string, value: unknown) =>
      Promise.try(() => {
        entries.set(key, structuredClone(value));
      }),
  };
};

describe("reviewed marks", () => {
  it("lists a saved mark with its head commit", async () => {
    const marks = createReviewedMarks(fakeKv(), () => 7);

    await marks.save({ number: 15, owner: "acme", repo: "api" }, "abc123");

    expect(await marks.list()).toEqual([
      { headOid: "abc123", markedAt: 7, ref: { number: 15, owner: "acme", repo: "api" } },
    ]);
  });

  it("keys a mark without regard to the case of the repository", async () => {
    const kv = fakeKv();
    const marks = createReviewedMarks(kv, () => 1);

    await marks.save({ number: 15, owner: "Acme", repo: "API" }, "abc123");
    await marks.save({ number: 15, owner: "acme", repo: "api" }, "def456");

    expect([...kv.entries.keys()]).toEqual(["reviewed:acme/api#15"]);
    expect(await marks.list()).toEqual([
      { headOid: "def456", markedAt: 1, ref: { number: 15, owner: "acme", repo: "api" } },
    ]);
  });

  it("deletes a mark", async () => {
    const marks = createReviewedMarks(fakeKv(), () => 1);
    await marks.save({ number: 15, owner: "acme", repo: "api" }, "abc123");

    await marks.delete({ number: 15, owner: "ACME", repo: "api" });

    expect(await marks.list()).toEqual([]);
  });

  it("ignores an invalid stored mark and keys of other features", async () => {
    const kv = fakeKv(
      new Map<string, unknown>([
        [
          "reviewed:acme/api#15",
          { headOid: "abc123", markedAt: 1, number: 15, owner: "acme", repo: "api", v: 2 },
        ],
        ["summary:acme/api#15", { body: "x" }],
      ]),
    );

    expect(await createReviewedMarks(kv, () => 1).list()).toEqual([]);
  });

  it("reads the mark of one PR without regard to case", async () => {
    const marks = createReviewedMarks(fakeKv(), () => 7);
    await marks.save({ number: 15, owner: "acme", repo: "api" }, "abc123");

    expect(await marks.get({ number: 15, owner: "Acme", repo: "API" })).toEqual({
      headOid: "abc123",
      markedAt: 7,
      ref: { number: 15, owner: "acme", repo: "api" },
    });
    expect(await marks.get({ number: 16, owner: "acme", repo: "api" })).toBeNull();
  });
});
