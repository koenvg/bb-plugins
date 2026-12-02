import { describe, expect, it, vi } from "vitest";
import { fetchNormalizedActivity } from "./activity-fetch.js";

function fixtureReply<Args extends unknown[], T>(build: (...args: Args) => T) {
  return (...args: Args): Promise<Awaited<T>> => {
    try {
      return Promise.resolve(build(...args));
    } catch (error) {
      return Promise.reject(error);
    }
  };
}

const time = Date.UTC(2026, 3, 23, 12);
const signal = () => new AbortController().signal;
describe("bounded profile endpoint", () => {
  it("uses only the fixed activity endpoint and returns no credentials or account claims", async () => {
    const token = `e30.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "private-id" } })).toString("base64url")}.signature`;
    const read = vi.fn(
      fixtureReply((url: string, init: RequestInit) => {
        expect(url).toBe("https://chatgpt.com/backend-api/wham/profiles/me");
        expect(init.redirect).toBe("error");
        const headers = init.headers as Record<string, string>;
        expect(headers.Authorization).toBe(`Bearer ${token}`);
        expect(headers["ChatGPT-Account-Id"]).toBe("private-id");
        return new Response(
          JSON.stringify({ email: "private@example.invalid", stats: { lifetime_tokens: 12 } }),
        );
      }),
    );
    const result = await fetchNormalizedActivity(token, signal(), read, () => time);
    expect(result.status).toBe("ok");
    expect(JSON.stringify(result)).not.toMatch(/private|signature|Authorization/);
    expect(result.snapshot?.observedAt).toBe(new Date(time).toISOString());
    expect(read).toHaveBeenCalledTimes(1);
  });
  it.each([401, 403, 429, 500, 302])(
    "returns fixed status for %i without reading raw errors",
    async (status) => {
      const response = new Response("private raw error", { status });
      const result = await fetchNormalizedActivity(
        "secret",
        signal(),
        () => Promise.resolve(response),
        () => time,
      );
      expect(result).toEqual({
        snapshot: null,
        status: status === 401 || status === 403 ? "auth-expired" : "service",
      });
      expect(response.body?.locked).toBe(false);
    },
  );
  it.each(["not-json", JSON.stringify({ stats: {} }), "x".repeat(65537)])(
    "rejects malformed/oversize data",
    async (body) => {
      expect(
        await fetchNormalizedActivity(
          "secret",
          signal(),
          fixtureReply(() => new Response(body)),
          () => time,
        ),
      ).toEqual({ snapshot: null, status: "unsupported" });
    },
  );
  it("cancels a stream at the byte limit, not the content-length claim", async () => {
    const cancel = vi.fn();
    let pulls = 0;
    const body = new ReadableStream<Uint8Array>({
      cancel,
      pull(controller) {
        pulls += 1;
        controller.enqueue(new Uint8Array(16384));
      },
    });
    expect(
      await fetchNormalizedActivity(
        "secret",
        signal(),
        fixtureReply(() => new Response(body)),
        () => time,
      ),
    ).toEqual({ snapshot: null, status: "unsupported" });
    expect(cancel).toHaveBeenCalled();
    expect(pulls).toBeLessThanOrEqual(6);
  });
  it("does not let a stalled body defeat cancellation", async () => {
    const controller = new AbortController();
    const cancel = vi.fn();
    const result = fetchNormalizedActivity(
      "secret",
      controller.signal,
      fixtureReply(() => new Response(new ReadableStream({ cancel }))),
      () => time,
    );
    await Promise.resolve();
    controller.abort();
    const result2 = await result;
    expect(result2.snapshot).toBeNull();
    expect(cancel).toHaveBeenCalled();
  });
  it("returns no arbitrary thrown error", async () => {
    expect(
      await fetchNormalizedActivity(
        "secret",
        signal(),
        () => Promise.reject(new Error("private error")),
        () => time,
      ),
    ).toEqual({ snapshot: null, status: "network" });
  });
});
