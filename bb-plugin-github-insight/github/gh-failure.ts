import { z } from "zod";

export const ghFailureSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("gh_missing") }),
  z.object({ kind: z.literal("gh_logged_out") }),
  z.object({ kind: z.literal("rate_limited"), resetAt: z.number().nullable() }),
  z.object({ kind: z.literal("failed"), message: z.string() }),
]);
export type GhFailure = z.infer<typeof ghFailureSchema>;

export interface GhProcessError {
  code: string | number | undefined;
  stderr: string;
  message: string;
}

const EXIT_AUTH_REQUIRED = 4;
const LOGGED_OUT = /gh auth login|Bad credentials|HTTP 401/u;
const RATE_LIMITED = /rate limit/iu;
const GITHUB_TIMEOUT = /http 504|unexpected end of json input/u;

export const isRateLimitMessage = function isRateLimitMessage(message: string): boolean {
  return RATE_LIMITED.test(message);
};

export const isGithubTimeout = function isGithubTimeout(failure: GhFailure): boolean {
  return (
    failure.kind === "failed" &&
    GITHUB_TIMEOUT.test(failure.message.replaceAll(/[A-Z]/gu, (letter) => letter.toLowerCase()))
  );
};

export const ghProcessError = function ghProcessError(error: unknown): GhProcessError {
  const fields = typeof error === "object" && error !== null ? error : {};
  const code = "code" in fields ? fields.code : undefined;
  return {
    code: typeof code === "string" || typeof code === "number" ? code : undefined,
    message: error instanceof Error ? error.message : String(error),
    stderr: "stderr" in fields ? String(fields.stderr) : "",
  };
};

export const classifyGhFailure = function classifyGhFailure(error: GhProcessError): GhFailure {
  if (error.code === "ENOENT") {
    return { kind: "gh_missing" };
  }
  const stderr = error.stderr.trim();
  if (RATE_LIMITED.test(stderr)) {
    return { kind: "rate_limited", resetAt: null };
  }
  if (error.code === EXIT_AUTH_REQUIRED || LOGGED_OUT.test(stderr)) {
    return { kind: "gh_logged_out" };
  }
  return { kind: "failed", message: stderr === "" ? error.message : stderr };
};

export const ghFailureText = function ghFailureText(failure: GhFailure): string {
  if (failure.kind === "gh_missing") {
    return "gh not installed";
  }
  if (failure.kind === "gh_logged_out") {
    return "gh not logged in";
  }
  if (failure.kind === "rate_limited") {
    return "rate limited";
  }
  return failure.message;
};

export const RATE_LIMITED_TEXT = ghFailureText({ kind: "rate_limited", resetAt: null });

export class GhFailureError extends Error {
  override name = "GhFailureError";
  readonly failure: GhFailure;

  constructor(failure: GhFailure) {
    super(ghFailureText(failure));
    this.failure = failure;
  }
}

export const RATE_LIMIT_ARGS = ["api", "rate_limit"];

const rateLimitSchema = z.object({
  resources: z.object({
    graphql: z.object({ remaining: z.number(), reset: z.number() }),
  }),
});

export const parseGraphqlRateLimitReset = function parseGraphqlRateLimitReset(
  response: unknown,
): number | null {
  const parsed = rateLimitSchema.safeParse(response);
  if (!parsed.success) {
    return null;
  }
  const { remaining, reset } = parsed.data.resources.graphql;
  return remaining === 0 ? reset * 1000 : null;
};
