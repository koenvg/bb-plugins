import { afterEach, describe, expect, it, vi } from "vitest";
import { createRateLimitPause, RATE_LIMIT_FALLBACK_MS } from "./rate-limit-pause";

describe("createRateLimitPause", () => {
  afterEach(() => vi.useRealTimers());

  it("is paused until the reset time", () => {
    vi.useFakeTimers({ now: 1000, toFake: ["Date"] });
    const pause = createRateLimitPause();
    expect(pause.isPaused()).toBe(false);

    pause.pauseUntilReset(5000);
    expect(pause.isPaused()).toBe(true);
    expect(pause.pausedUntil()).toBe(5000);

    vi.setSystemTime(5000);
    expect(pause.isPaused()).toBe(false);
  });

  it("pauses for the fallback time without a reset time", () => {
    vi.useFakeTimers({ now: 1000, toFake: ["Date"] });
    const pause = createRateLimitPause();
    pause.pauseUntilReset(null);
    expect(pause.pausedUntil()).toBe(1000 + RATE_LIMIT_FALLBACK_MS);
  });

  it("keeps a later pause when an earlier one arrives", () => {
    vi.useFakeTimers({ now: 1000, toFake: ["Date"] });
    const pause = createRateLimitPause();
    pause.pauseUntilReset(9000);
    pause.pauseUntilReset(4000);
    expect(pause.pausedUntil()).toBe(9000);
  });
});
