import { describe, expect, it } from "vitest";
import { checkFailure, parseFailureAnnotations } from "./failure";
import type { AnnotationNode } from "./failure";

const annotation = function annotation(
  level: AnnotationNode["annotationLevel"],
  message: string,
  line = 1,
): AnnotationNode {
  return {
    annotationLevel: level,
    location: { start: { line } },
    message,
    path: "src/app.ts",
  };
};

const detailsResponse = function detailsResponse(runs: Record<string, AnnotationNode[]>): unknown {
  return {
    data: {
      nodes: Object.entries(runs).map(([id, nodes]) => ({
        annotations: { nodes },
        id,
      })),
    },
  };
};

describe("parseFailureAnnotations", () => {
  it("drops warning and notice annotations", () => {
    const annotations = parseFailureAnnotations(
      detailsResponse({
        CR_1: [
          annotation("WARNING", "unused variable"),
          annotation("FAILURE", "Process completed with exit code 1.", 12),
          annotation("NOTICE", "cache hit"),
        ],
      }),
    );

    expect(annotations.get("CR_1")).toEqual([
      { line: 12, message: "Process completed with exit code 1.", path: "src/app.ts" },
    ]);
  });

  it("skips runs that GitHub no longer knows", () => {
    const annotations = parseFailureAnnotations({ data: { nodes: [null] } });

    expect(annotations.size).toBe(0);
  });
});

describe("checkFailure", () => {
  it("uses the first failure annotation when the check has no reason text", () => {
    const failure = checkFailure(
      ["", null],
      [{ line: 1, message: "Process completed with exit code 1.", path: ".github" }],
    );

    expect(failure.reason).toBe("Process completed with exit code 1.");
  });

  it("prefers the first reason text that is not blank", () => {
    const annotations = [{ line: 1, message: "annotation", path: "a" }];

    expect(checkFailure(["3 tests failed", "s"], annotations).reason).toBe("3 tests failed");
    expect(checkFailure([" ", "Lint failed"], annotations).reason).toBe("Lint failed");
  });

  it("shows at most 5 annotations and gives the total", () => {
    const annotations = Array.from({ length: 7 }, (_, index) => ({
      line: index + 1,
      message: `error ${index + 1}`,
      path: "src/app.ts",
    }));

    const failure = checkFailure([null, null], annotations);

    expect(failure.annotations.map((shown) => shown.line)).toEqual([1, 2, 3, 4, 5]);
    expect(failure.annotationCount).toBe(7);
  });

  it("gives an empty reason when there is no reason text", () => {
    expect(checkFailure([null, null], []).reason).toBe("");
  });
});
