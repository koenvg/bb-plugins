import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readTextFile } from "./read-text-file";

const { join } = nodePath;

describe("readTextFile", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "read-text-file-"));
  });

  afterEach(async () => {
    await rm(dir, { force: true, recursive: true });
  });

  it("reads a path relative to the working directory", async () => {
    await writeFile(join(dir, "reply.md"), "Renamed in abc123\n");

    const result = await readTextFile({ cwd: dir, path: "reply.md" });

    expect(result).toEqual({ ok: true, text: "Renamed in abc123\n" });
  });

  it("reads an absolute path without a working directory", async () => {
    await writeFile(join(dir, "reply.md"), "Done");

    const result = await readTextFile({
      cwd: null,
      path: join(dir, "reply.md"),
    });

    expect(result).toEqual({ ok: true, text: "Done" });
  });

  it("names a missing file", async () => {
    const result = await readTextFile({ cwd: dir, path: "missing.md" });

    expect(result).toEqual({ message: "File not found: missing.md", ok: false });
  });

  it("refuses a file over 64 KB", async () => {
    await writeFile(join(dir, "big.md"), "x".repeat(64 * 1024 + 1));

    const result = await readTextFile({ cwd: dir, path: "big.md" });

    expect(result).toEqual({ message: "File is larger than 64 KB: big.md", ok: false });
  });

  it("reads a file of exactly 64 KB", async () => {
    await writeFile(join(dir, "limit.md"), "x".repeat(64 * 1024));

    const result = await readTextFile({ cwd: dir, path: "limit.md" });

    expect(result).toMatchObject({ ok: true });
  });

  it("refuses a relative path without a working directory", async () => {
    const result = await readTextFile({ cwd: null, path: "reply.md" });

    expect(result).toEqual({
      message: "Relative path without a working directory: reply.md",
      ok: false,
    });
  });

  it("refuses a device such as /dev/zero", async () => {
    const result = await readTextFile({ cwd: null, path: "/dev/zero" });

    expect(result).toEqual({ message: "Not a regular file: /dev/zero", ok: false });
  });

  it("refuses a named pipe without waiting for a writer", async () => {
    execFileSync("mkfifo", [join(dir, "pipe")]);

    const result = await readTextFile({ cwd: dir, path: "pipe" });

    expect(result).toEqual({ message: "Not a regular file: pipe", ok: false });
  });

  it("refuses a directory", async () => {
    await mkdir(join(dir, "folder"));

    const result = await readTextFile({ cwd: dir, path: "folder" });

    expect(result).toEqual({ message: "Not a regular file: folder", ok: false });
  });
});
