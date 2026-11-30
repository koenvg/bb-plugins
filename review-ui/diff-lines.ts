export type DiffSide = "additions" | "deletions";

export interface DiffLines {
  additions: Set<number>;
  deletions: Set<number>;
  contextOldToNew: Map<number, number>;
}

const HUNK_HEADER = /^@@ -(?<beforeLine>\d+)(?:,\d+)? \+(?<afterLine>\d+)(?:,\d+)? @@/u;

export const diffLines = function diffLines(patch: string): DiffLines {
  const lines: DiffLines = {
    additions: new Set(),
    contextOldToNew: new Map(),
    deletions: new Set(),
  };
  let oldLine = 0;
  let newLine = 0;
  for (const text of patch.split("\n")) {
    const header = HUNK_HEADER.exec(text);
    if (header !== null) {
      oldLine = Number(header[1]);
      newLine = Number(header[2]);
    } else if (text.startsWith("+")) {
      lines.additions.add(newLine);
      newLine += 1;
    } else if (text.startsWith("-")) {
      lines.deletions.add(oldLine);
      oldLine += 1;
    } else if (text.startsWith(" ")) {
      lines.contextOldToNew.set(oldLine, newLine);
      lines.additions.add(newLine);
      newLine += 1;
      lines.deletions.add(oldLine);
      oldLine += 1;
    }
  }
  return lines;
};

export const commentAnchorLine = function commentAnchorLine(
  lines: DiffLines,
  side: DiffSide,
  line: number,
): { side: DiffSide; line: number } {
  const newLine = side === "deletions" ? lines.contextOldToNew.get(line) : undefined;
  return newLine === undefined ? { line, side } : { line: newLine, side: "additions" };
};
