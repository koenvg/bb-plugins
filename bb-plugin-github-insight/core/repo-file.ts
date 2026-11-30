import type { z } from "zod";
import { imagePathSchema, imageShaSchema } from "./image-content";
import { imageRepoSchema } from "./pr-image-basis";

export const repoFileSchema = imageRepoSchema
  .extend({ path: imagePathSchema, sha: imageShaSchema })
  .strict();
export type RepoFile = z.infer<typeof repoFileSchema>;

const RAW_FILE_URL = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/raw\/([a-f0-9]{40})\/([^?#]+)$/i;

const decodedPath = function decodedPath(encoded: string): string | null {
  try {
    const segments = encoded.split("/").map(decodeURIComponent);
    return segments.some((segment) => segment.includes("/")) ? null : segments.join("/");
  } catch {
    return null;
  }
};

export const repoFileFromRawUrl = function repoFileFromRawUrl(url: string): RepoFile | null {
  const [, owner, repo, sha, encodedPath = ""] = RAW_FILE_URL.exec(url) ?? [];
  const parsed = repoFileSchema.safeParse({
    owner,
    path: decodedPath(encodedPath),
    repo,
    sha,
  });
  return parsed.success ? parsed.data : null;
};
