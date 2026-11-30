import { fail as missingValue } from "node:assert/strict";
import { expect, it, vi } from "vitest";
import { runPiTransientAuthConstruction } from "./rpc-session.js";

it("exhausts the initial construction and eight transient-auth retries deterministically", async () => {
  const errors = Array.from({ length: 9 }, (_, index) => new Error(`mismatch ${index + 1}`));
  const attempt = vi.fn(() =>
    Promise.try(() => ({
      error: errors[attempt.mock.calls.length - 1] ?? missingValue("Expected a non-null value"),
      ok: false as const,
    })),
  );
  const discardFailedAttempt = vi.fn();
  const waitBeforeRetry = vi.fn(() => Promise.try(() => undefined));

  await expect(
    runPiTransientAuthConstruction({
      attempt,
      discardFailedAttempt,
      isClosed: () => false,
      waitBeforeRetry,
    }),
  ).rejects.toBe(errors[8]);

  expect(attempt).toHaveBeenCalledTimes(9);
  expect(discardFailedAttempt).toHaveBeenCalledTimes(8);
  expect(waitBeforeRetry).toHaveBeenCalledTimes(8);
});
