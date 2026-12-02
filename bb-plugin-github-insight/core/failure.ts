import { z } from "zod";

export const MAX_SHOWN_ANNOTATIONS = 5;

const annotationNodeSchema = z.object({
  annotationLevel: z.enum(["FAILURE", "WARNING", "NOTICE"]).nullable(),
  location: z.object({ start: z.object({ line: z.number() }) }),
  message: z.string(),
  path: z.string(),
});
export type AnnotationNode = z.infer<typeof annotationNodeSchema>;

const checkRunDetailsSchema = z.object({
  data: z.object({
    nodes: z.array(
      z
        .object({
          annotations: z.object({ nodes: z.array(annotationNodeSchema) }),
          id: z.string(),
        })
        .nullable(),
    ),
  }),
});

export const annotationSchema = z.object({
  line: z.number(),
  message: z.string(),
  path: z.string(),
});
export type Annotation = z.infer<typeof annotationSchema>;

export const checkFailureSchema = z.object({
  annotationCount: z.number(),
  annotations: z.array(annotationSchema),
  reason: z.string(),
});
export type CheckFailure = z.infer<typeof checkFailureSchema>;

export const parseFailureAnnotations = function parseFailureAnnotations(
  response: unknown,
): Map<string, Annotation[]> {
  const runs = checkRunDetailsSchema.parse(response).data.nodes;
  const byRunId = new Map<string, Annotation[]>();
  for (const run of runs) {
    if (run === null) {
      continue;
    }
    byRunId.set(
      run.id,
      run.annotations.nodes
        .filter((node) => node.annotationLevel === "FAILURE")
        .map((node) => ({
          line: node.location.start.line,
          message: node.message,
          path: node.path,
        })),
    );
  }
  return byRunId;
};

const firstNonEmpty = function firstNonEmpty(...texts: (string | null | undefined)[]): string {
  return texts.find((text) => text !== null && text !== undefined && text.trim() !== "") ?? "";
};

export const checkFailure = function checkFailure(
  reasonTexts: readonly (string | null)[],
  annotations: readonly Annotation[],
): CheckFailure {
  return {
    annotationCount: annotations.length,
    annotations: annotations.slice(0, MAX_SHOWN_ANNOTATIONS),
    reason: firstNonEmpty(...reasonTexts, annotations[0]?.message),
  };
};
