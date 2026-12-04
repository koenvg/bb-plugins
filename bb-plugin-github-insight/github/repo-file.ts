import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";
import { imageShaSchema } from "../core/image-content";
import { repoFileSchema } from "../core/repo-file";
import type { RepoFile } from "../core/repo-file";

const run = promisify(execFile);
const contentsSchema = z.object({
  content: z.string(),
  encoding: z.string(),
  sha: imageShaSchema,
  size: z.number().int().nonnegative(),
});
const blobSchema = z.object({ content: z.string(), encoding: z.literal("base64") });
interface GhOptions {
  signal: AbortSignal;
  maxBuffer: number;
  timeout: number;
}
type RepoFileRead =
  | { ok: true; bytes: Buffer }
  | { ok: false; code: "too_large" | "auth" | "missing" | "read" };

const ghJson = async function ghJson<T>(
  path: string,
  schema: z.ZodType<T>,
  options: GhOptions,
): Promise<T> {
  const { stdout } = await run("gh", ["api", path], options);
  return schema.parse(JSON.parse(stdout));
};

const base64JsonBudget = function base64JsonBudget(maxBytes: number): number {
  const base64Bytes = Math.ceil(maxBytes / 3) * 4;
  const escapedNewlines = Math.ceil(base64Bytes / 60) * 2;
  return base64Bytes + escapedNewlines + 65_536;
};

export const readRepoFile = async function readRepoFile(
  file: RepoFile,
  maxBytes: number,
  signal: AbortSignal,
): Promise<RepoFileRead> {
  const options = { maxBuffer: base64JsonBudget(maxBytes), signal, timeout: 20_000 };
  try {
    const { owner, repo, sha, path } = repoFileSchema.parse(file);
    const contentsPath = path.split("/").map(encodeURIComponent).join("/");
    const contents = await ghJson(
      `repos/${owner}/${repo}/contents/${contentsPath}?ref=${encodeURIComponent(sha)}`,
      contentsSchema,
      options,
    );
    if (contents.size > maxBytes) {
      return { code: "too_large", ok: false };
    }
    const inline = contents.encoding === "base64" && contents.content !== "";
    const blob = inline
      ? contents
      : await ghJson(`repos/${owner}/${repo}/git/blobs/${contents.sha}`, blobSchema, options);
    const bytes = Buffer.from(blob.content, "base64");
    return bytes.length === contents.size ? { bytes, ok: true } : { code: "read", ok: false };
  } catch (error) {
    const fields = typeof error === "object" && error !== null ? error : {};
    if ("code" in fields && fields.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
      return { code: "too_large", ok: false };
    }
    const stderr = "stderr" in fields ? String(fields.stderr) : "";
    if (
      /\b(?:401|403)\b|authentication|not logged/u.test(
        stderr.replaceAll(/[A-Z]/gu, (letter) => letter.toLowerCase()),
      )
    ) {
      return { code: "auth", ok: false };
    }
    if (/\b404\b/u.test(stderr)) {
      return { code: "missing", ok: false };
    }
    return { code: "read", ok: false };
  }
};
