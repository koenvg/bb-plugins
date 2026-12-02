import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { z } from "zod";

const sessionHeaderSchema = z
  .object({
    cwd: z.string(),
    type: z.literal("session"),
  })
  .passthrough();

export const piSessionNeedsRelocation = function piSessionNeedsRelocation(
  sessionFile: string,
  cwd: string,
): boolean {
  if (!statSync(cwd).isDirectory()) {
    throw new Error(`Cannot resume: working directory "${cwd}" is not a directory.`);
  }
  let contents: string;
  try {
    contents = readFileSync(sessionFile, "utf-8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return false;
    }
    throw error;
  }
  const newline = contents.indexOf("\n");
  const header = sessionHeaderSchema.parse(
    JSON.parse(newline === -1 ? contents : contents.slice(0, newline)),
  );
  return (
    header.cwd !== cwd &&
    !(existsSync(header.cwd) && realpathSync(header.cwd) === realpathSync(cwd))
  );
};
