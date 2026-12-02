import { execFileSync } from "node:child_process";
import { mkdtemp, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readWorkspaceVideo } from "./workspace-video";
import { MAX_VIDEO_BYTES } from "./video-content";

const { join } = nodePath;

const roots: string[] = [];
const bytes = Buffer.from("000000186674797069736f6d0000000069736f6d6d703432", "hex");
const signal = () => new AbortController().signal;
const root = async function root() {
  const path = await mkdtemp(join(tmpdir(), "bb-video-"));
  roots.push(path);
  return path;
};
afterEach(async () => {
  await Promise.all(roots.splice(0).map((path) => rm(path, { force: true, recursive: true })));
});
describe("bounded workspace video host reader", () => {
  it("reads immutable commits and first parents without live workspace bytes", async () => {
    const path = await root();
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", path, ...args], { encoding: "utf-8" }).trim();
    git("init", "-q");
    await writeFile(join(path, "old.mp4"), bytes);
    git("add", ".");
    git(
      "-c",
      "user.name=Video Fixture",
      "-c",
      "user.email=video@example.invalid",
      "commit",
      "-qm",
      "before",
    );
    const before = git("rev-parse", "HEAD");
    await writeFile(join(path, "new.mp4"), Buffer.concat([bytes, Buffer.from("after")]));
    git("add", ".");
    git(
      "-c",
      "user.name=Video Fixture",
      "-c",
      "user.email=video@example.invalid",
      "commit",
      "-qm",
      "after",
    );
    const after = git("rev-parse", "HEAD");
    await writeFile(join(path, "old.mp4"), "live data must not be read");
    expect(
      await readWorkspaceVideo(
        {
          path: "old.mp4",
          revision: { firstParent: false, kind: "commit", sha: before },
          root: path,
        },
        signal(),
      ),
    ).toMatchObject({ content: bytes.toString("base64"), kind: "ready" });
    expect(
      await readWorkspaceVideo(
        {
          path: "old.mp4",
          revision: { firstParent: true, kind: "commit", sha: after },
          root: path,
        },
        signal(),
      ),
    ).toMatchObject({ content: bytes.toString("base64"), kind: "ready" });
    expect(
      await readWorkspaceVideo(
        {
          path: "new.mp4",
          revision: { firstParent: false, kind: "commit", sha: after },
          root: path,
        },
        signal(),
      ),
    ).toMatchObject({
      content: Buffer.concat([bytes, Buffer.from("after")]).toString("base64"),
      kind: "ready",
    });
  });
  it("reads live files but rejects oversized files, directories and escaping symlinks", async () => {
    const path = await root();
    const outside = await root();
    await writeFile(join(path, "clip.mp4"), bytes);
    const request = { path: "clip.mp4", revision: { kind: "working-tree" as const }, root: path };
    expect(await readWorkspaceVideo(request, signal())).toMatchObject({
      kind: "ready",
      sizeBytes: 24,
    });
    await truncate(join(path, "clip.mp4"), MAX_VIDEO_BYTES + 1);
    expect(await readWorkspaceVideo(request, signal())).toMatchObject({
      code: "too_large",
      kind: "error",
    });
    await writeFile(join(outside, "secret.mp4"), bytes);
    await symlink(join(outside, "secret.mp4"), join(path, "escape.mp4"));
    expect(await readWorkspaceVideo({ ...request, path: "escape.mp4" }, signal())).toMatchObject({
      code: "read",
      kind: "error",
    });
    expect(await readWorkspaceVideo({ ...request, path: "../secret.mp4" }, signal())).toMatchObject(
      { code: "read", kind: "error" },
    );
    expect(await readWorkspaceVideo({ ...request, path: "missing.mp4" }, signal())).toMatchObject({
      code: "read",
      kind: "error",
    });
  });
  it("rejects an aborted request", async () => {
    const controller = new AbortController();
    controller.abort();
    expect(
      await readWorkspaceVideo(
        { path: "clip.webm", revision: { kind: "working-tree" }, root: await root() },
        controller.signal,
      ),
    ).toMatchObject({ code: "read", kind: "error" });
  });
});
