import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { piSessionNeedsRelocation } from "./session-cwd.js";

const { join } = path;

it("does not modify a session when its requested directory or header is invalid", () => {
  const root = mkdtempSync(join(tmpdir(), "bb-pi-relocation-invalid-"));
  const file = join(root, "session.jsonl");
  try {
    const contents = `${JSON.stringify({ cwd: root, type: "session" })}\n`;
    writeFileSync(file, contents);
    expect(() => piSessionNeedsRelocation(file, join(root, "missing"))).toThrow();
    expect(readFileSync(file, "utf-8")).toBe(contents);
    expect(() => piSessionNeedsRelocation(file, file)).toThrow("not a directory");
    expect(readFileSync(file, "utf-8")).toBe(contents);
    writeFileSync(file, "invalid header\nuntouched history\n");
    expect(() => piSessionNeedsRelocation(file, root)).toThrow();
    expect(readFileSync(file, "utf-8")).toBe("invalid header\nuntouched history\n");
    expect(readdirSync(root)).toEqual(["session.jsonl"]);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

it("requires relocation only for a different directory", () => {
  const root = mkdtempSync(join(tmpdir(), "bb-pi-relocation-file-"));
  const file = join(root, "session.jsonl");
  try {
    expect(piSessionNeedsRelocation(file, root)).toBe(false);
    writeFileSync(file, JSON.stringify({ cwd: realpathSync(root), type: "session" }));
    expect(piSessionNeedsRelocation(file, root)).toBe(false);
    const contents = JSON.stringify({
      cwd: join(root, "removed"),
      type: "session",
    });
    writeFileSync(file, contents);
    expect(piSessionNeedsRelocation(file, root)).toBe(true);
    expect(readFileSync(file, "utf-8")).toBe(contents);
    expect(readdirSync(root)).toEqual(["session.jsonl"]);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});
