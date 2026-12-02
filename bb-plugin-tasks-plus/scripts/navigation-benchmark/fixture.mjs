import { mkdir, writeFile, readFile, readdir, lstat, unlink, rmdir } from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";

const { join } = path;

const digest = (data) => createHash("sha256").update(data).digest("hex");
const serialize = (fixture) => `${JSON.stringify(fixture, null, 2)}\n`;
// One digest for the canonical fixture file bytes and the browser-run identity.
export const fixtureDigest = (fixture) => digest(serialize(fixture));
export const createFixture = function createFixture(owner, count = 100) {
  if (!/^bbp60-[a-z0-9-]{3,48}$/u.test(owner)) {
    throw new Error("Use an owned bbp60- name.");
  }
  const labels = ["Documentation", "Backend", "Review"].map((name, i) =>
    Object.fromEntries([
      ["id", `${owner}-label-${i}`],
      ["name", name],
      ["color", ["blue", "green", "gray"][i]],
    ]),
  );
  const tasks = Array.from({ length: count }, (_, i) => {
    const key = `BENCH-${i + 1}`;
    const marker = `${owner} description ${key}`;
    const intro = `## ${marker}\n\nCheck the native Ticket pane for ${key}.\n\n- Keep the selected row and description together.\n- Keep description drafts on their original task.\n\n[Reference](https://example.com/benchmark)\n\n`;
    const paragraph =
      "The reviewer checks the current description, dates and labels before moving to the next task. Save failures must keep the original task and its draft available.\n\n";
    const description =
      intro +
      paragraph.repeat(Math.ceil((2048 - Buffer.byteLength(intro)) / Buffer.byteLength(paragraph)));
    return Object.fromEntries([
      ["id", `${owner}-task-${i + 1}`],
      ["key", key],
      ["owner", owner],
      ["title", `${owner} task ${i + 1}`],
      [
        "status",
        i < 10 || i === 99
          ? "todo"
          : ["backlog", "todo", "in_progress", "in_review", "done"][i % 5],
      ],
      ["priority", ["none", "low", "medium", "high"][i % 4]],
      [
        "dueDate",
        `2026-${String(10 + (i % 3)).padStart(2, "0")}-${String(1 + (i % 28)).padStart(2, "0")}`,
      ],
      ["labelIds", [labels[i % 3].id]],
      ["description", description],
      ["marker", marker],
    ]);
  });
  const warmKeys = tasks.slice(0, 10).map((t) => t.key);
  // Ten visits in each direction, repeated twice: 36 movements with A-B-A returns.
  const movements = [...warmKeys.slice(1), ...warmKeys.slice(0, -1).toReversed()];
  return Object.fromEntries([
    ["schemaVersion", 1],
    ["owner", owner],
    ["project", { name: owner, prefix: "BENCH" }],
    ["labels", labels],
    ["tasks", tasks],
    ["warmKeys", warmKeys],
    ["movements", [...movements, ...movements]],
  ]);
};
export const writeFixture = async function writeFixture(dir, owner) {
  const fixture = serialize(createFixture(owner));
  // Refuse existing paths. Never replace or merge a user's directory.
  await mkdir(dir);
  await writeFile(join(dir, "fixture.json"), fixture, { flag: "wx" });
  await writeFile(
    join(dir, "ownership.json"),
    `${JSON.stringify({ owner, sha256: digest(fixture) })}\n`,
    { flag: "wx" },
  );
};
export const cleanupFixture = async function cleanupFixture(dir, owner) {
  const directory = await lstat(dir);
  if (!directory.isDirectory()) {
    throw new Error("Not an owned directory.");
  }
  const linkCheck = await lstat(dir);
  if (linkCheck.isSymbolicLink()) {
    throw new Error("Not an owned directory.");
  }
  const names = await readdir(dir);
  names.sort();
  if (names.join(",") !== "fixture.json,ownership.json") {
    throw new Error("Unexpected files; cleanup refused.");
  }
  await Array.fromAsync(names, async (name) => {
    const file = await lstat(join(dir, name));
    if (!file.isFile()) {
      throw new Error("Not an owned regular file.");
    }
  });
  const identity = JSON.parse(await readFile(join(dir, "ownership.json"), "utf-8"));
  const bytes = await readFile(join(dir, "fixture.json"));
  if (
    identity.owner !== owner ||
    JSON.parse(bytes).owner !== owner ||
    identity.sha256 !== digest(bytes)
  ) {
    throw new Error("Owner or digest changed; cleanup refused.");
  }
  await Array.fromAsync(names, (name) => unlink(join(dir, name)));
  await rmdir(dir);
};
