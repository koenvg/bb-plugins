const WORKLOADS = {
  lock: { count: 1, gap: true, lines: 3400 },
  many: { count: 240, gap: false, lines: 120 },
  small: { count: 2, gap: true, lines: 120 },
};

export const workloadNames = Object.keys(WORKLOADS);

export const workload = (name) => {
  const { count, lines, gap } = WORKLOADS[name];
  const entries = Array.from({ length: count }, (_, index) => {
    const path = name === "lock" ? "bun.lock" : `src/file-${String(index).padStart(3, "0")}.ts`;
    const size = name === "many" && index % 50 === 7 ? lines * 20 : lines;
    const old = Array.from({ length: size }, (_line, i) =>
      name === "lock"
        ? `    "library-${i + 1}": ["library-${i + 1}@1.0.0", "", { "dependencies": { "dep": "^1.0.0" } }, "sha512-${"abcdef1234567890".repeat(i % 7)}"],\n`
        : `export function value${index}_${i + 1}(input: number) { return input * ${i + 1}; }\n`,
    );
    const next = [...old];
    const starts = gap
      ? [17, ...(name === "lock" ? Array.from({ length: 28 }, (_gap, i) => 449 + i * 100) : [])]
      : [1];
    const body = [];
    let changes = 0;
    for (const start of starts) {
      const length = gap ? 7 : size;
      body.push(`@@ -${start},${length} +${start},${length} @@\n`);
      for (let offset = 0; offset < length; offset += 1) {
        const line = start - 1 + offset;
        if (gap ? offset === 3 : offset % 6 === 0) {
          next[line] = old[line].replaceAll(
            name === "lock" ? "1.0.0" : "input *",
            name === "lock" ? "2.0.0" : "input +",
          );
          body.push(`-${old[line]}`, `+${next[line]}`);
          changes += 1;
        } else {
          body.push(` ${old[line]}`);
        }
      }
    }
    const file = {
      additions: changes,
      binary: false,
      deletions: changes,
      loadMode: "auto",
      path,
      previousPath: null,
      status: "modified",
    };
    const patch = `diff --git a/${path} b/${path}\nindex 1111111..2222222 100644\n--- a/${path}\n+++ b/${path}\n${body.join("")}`;
    return [path, { file, lines: size, next: next.join(""), old: old.join(""), patch }];
  });
  return Object.fromEntries(entries);
};

const side = (contents, revision) => ({
  contents,
  kind: "text",
  revision,
  sizeBytes: Buffer.byteLength(contents),
});

export const fixtureRpc = (entries) => {
  const paths = Object.keys(entries);
  const sha = "1".repeat(40);
  const target = { kind: "all" };
  const basis = { environmentId: "env_perf", headSha: sha, mergeBaseRef: sha, target };
  const patches = (selected) =>
    Object.fromEntries(selected.map((path) => [path, entries[path].patch]));
  return {
    getChanges: () => ({
      commits: [],
      environmentId: basis.environmentId,
      files: Object.values(entries).map(({ file }) => file),
      imageBasis: basis,
      kind: "ok",
      patches: patches(paths.slice(0, 10)),
      query: { mergeBaseBranch: "origin/main", target: "all" },
    }),
    getPatches: ({ paths: selected }) => ({ kind: "ok", patches: patches(selected) }),
    getTextContext: ({ file: { path }, patch }) => {
      const entry = entries[path];
      if (patch !== entry.patch) {
        throw new Error(`Unexpected context patch for ${path}`);
      }
      return {
        kind: "ready",
        new: side(entry.next, { kind: "working_tree", path }),
        old: side(entry.old, { kind: "commit", path, sha, side: "new" }),
      };
    },
  };
};
