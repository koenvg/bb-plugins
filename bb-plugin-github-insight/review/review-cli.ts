import { cliCommand, defineCli, PluginCliError } from "@get-bb/plugin-sdk";
import type { PluginCliContext } from "@get-bb/plugin-sdk";
import type {
  ReadTextFileRequest,
  ReadTextFileResult,
  ReviewQueueResult,
  UploadImageRequest,
  UploadImageResult,
} from "../contract";
import { parseAttachSpec, withAttachments } from "../core/attachments";
import type { Attachment } from "../core/attachments";
import type { PrTarget } from "../pr-lookup";
import {
  formatReviewDrafts,
  formatReviewList,
  reviewCommentEntries,
  reviewListEntries,
} from "../core/review-list";
import type { ReviewCommentEntry, ReviewListEntry } from "../core/review-list";
import { formatQueueList, queueListOf } from "../core/queue-list";
import type { QueueList } from "../core/queue-list";
import { MAX_THREAD_PAGES } from "../core/review-threads";
import type { ReviewThread } from "../core/review-threads";
import type { ThreadPlacement } from "../core/thread-placement";
import type { PrLoad, ReviewService } from "./review-service";

interface ReviewCliDeps {
  review: ReviewService;
  readTextFile: (hostId: string, request: ReadTextFileRequest) => Promise<ReadTextFileResult>;
  uploadImage: (hostId: string, request: UploadImageRequest) => Promise<UploadImageResult>;
  readReviewQueue: () => Promise<ReviewQueueResult>;
  now: () => number;
}

const bodyOptions = {
  body: { description: "Draft text", placeholder: "text", type: "string" },
  "body-file": {
    description: "File with the draft text, max 64 KB, relative to the working directory",
    placeholder: "path",
    type: "string",
  },
} as const;

const commentBodyOptions = {
  ...bodyOptions,
  attach: {
    description:
      "PNG, JPEG, or GIF screenshot to add below the text, max 10 MB, relative to the working directory. Uploads to GitHub when the draft is saved. Text after the first # is the alt text",
    placeholder: "path[#alt]",
    repeatable: true,
    type: "string",
  },
} as const;

const commentBodyConstraints = [
  { kind: "at-most-one", options: ["body", "body-file"] },
  { kind: "at-least-one", options: ["body", "body-file", "attach"] },
] as const;

const draftIdPositional = {
  description: "Comment draft id from `review list`",
  name: "draft-id",
  required: true,
} as const;

// The SDK renders help in key order. Keep help and JSON stdout stable independently of source order.
const withKeyOrder = function withKeyOrder<const T extends object>(
  value: T,
  keys: readonly (keyof T & string)[],
): T {
  return { ...Object.fromEntries(keys.map((key) => [key, value[key]])), ...value };
};

const formatQueueListJson = function formatQueueListJson(list: QueueList): string {
  const prs = list.prs.map((pr) =>
    withKeyOrder(pr, ["key", "title", "url", "author", "section", "marks", "labels", "thread"]),
  );
  return `${JSON.stringify(withKeyOrder({ ...list, prs }, ["loadedAt", "truncated", "error", "prs"]), null, 2)}\n`;
};

const formatReviewListJson = function formatReviewListJson(
  entries: readonly ReviewListEntry[],
  drafts: readonly ReviewCommentEntry[],
  summary: string | null,
): string {
  const threads = entries.map((entry) => {
    const comments = entry.comments.map((comment) =>
      withKeyOrder(comment, ["author", "createdAt", "body", "url"]),
    );
    return withKeyOrder({ ...entry, comments }, [
      "id",
      "path",
      "line",
      "outdated",
      "hasDraft",
      "hasMoreComments",
      "comments",
    ]);
  });
  const comments = drafts.map((draft) =>
    withKeyOrder(draft, [
      "id",
      "body",
      "path",
      "side",
      "line",
      "startLine",
      "commitOid",
      "attachments",
    ]),
  );
  return `${JSON.stringify(withKeyOrder({ comments, summary, threads }, ["threads", "comments", "summary"]), null, 2)}\n`;
};

const loaded = function loaded<T>(load: PrLoad<T>, threadId: string) {
  if (load.kind === "no_pr") {
    throw new PluginCliError("No pull request for this thread");
  }
  if (load.kind === "error") {
    throw new PluginCliError(load.message);
  }
  return { ...load, threadId };
};

const threadIdOf = function threadIdOf(ctx: PluginCliContext): string {
  if (ctx.threadId === undefined) {
    throw new PluginCliError("Not running in a bb thread", {
      hint: "Run this command from an agent in a bb thread.",
    });
  }
  return ctx.threadId;
};

const findThread = function findThread(
  placement: ThreadPlacement,
  id: string,
): ReviewThread | undefined {
  return (
    placement.placed.find(({ thread }) => thread.id === id)?.thread ??
    placement.outdated.find((thread) => thread.id === id)
  );
};

const unknownCommentDraft = function unknownCommentDraft(draftId: string) {
  return new PluginCliError(`Unknown comment draft: ${draftId}`, {
    hint: "Run `bb github-insight review list` for the draft ids.",
  });
};

export const createReviewCli = function createReviewCli(deps: ReviewCliDeps) {
  const loadReview = async function loadReview(ctx: PluginCliContext) {
    const threadId = threadIdOf(ctx);
    return loaded(await deps.review.load(threadId), threadId);
  };

  const loadTarget = async function loadTarget(ctx: PluginCliContext) {
    const threadId = threadIdOf(ctx);
    return loaded(await deps.review.loadTarget(threadId), threadId);
  };

  const readBody = async function readBody(
    hostId: string,
    options: { body?: string; "body-file"?: string },
    ctx: PluginCliContext,
  ) {
    const path = options["body-file"];
    if (path === undefined) {
      return options.body ?? "";
    }
    const result = await deps.readTextFile(hostId, { cwd: ctx.cwd ?? null, path });
    if (!result.ok) {
      throw new PluginCliError(result.message);
    }
    return result.text;
  };

  const uploadAttachments = async function uploadAttachments(
    target: PrTarget,
    specs: readonly string[],
    ctx: PluginCliContext,
  ): Promise<Attachment[]> {
    const attachments: Attachment[] = [];
    await Array.fromAsync(specs, async (spec) => {
      const { path, alt } = parseAttachSpec(spec);
      if (path === "") {
        throw new PluginCliError(`--attach needs a file path: ${spec}`);
      }
      const result = await deps.uploadImage(target.hostId, {
        cwd: ctx.cwd ?? null,
        owner: target.ref.owner,
        path,
        repo: target.ref.repo,
      });
      if (!result.ok) {
        throw new PluginCliError(`Could not attach ${path}: ${result.message}`);
      }
      attachments.push({ alt, url: result.url });
    });
    return attachments;
  };

  const storedQueueList = async function storedQueueList(): Promise<QueueList> {
    const load = queueListOf(await deps.readReviewQueue());
    if (load.kind === "loading") {
      throw new PluginCliError("The review queue has not loaded yet", {
        hint: "The queue loads when bb starts, then every 5 minutes. Try again in a moment.",
      });
    }
    if (load.kind === "error") {
      throw new PluginCliError(load.message);
    }
    return load.list;
  };

  return defineCli({
    commands: withKeyOrder(
      {
        "queue list": cliCommand({
          options: { json: { description: "Print JSON", type: "boolean" } },
          run: async ({ options }) => {
            const list = await storedQueueList();
            return {
              exitCode: 0,
              stdout: options.json ? formatQueueListJson(list) : formatQueueList(list),
            };
          },
          summary:
            "List the pull requests in the review queue, with their marks and linked review threads. Reads the stored queue, never calls GitHub.",
        }),
        "review comment": cliCommand({
          constraints: commentBodyConstraints,
          description:
            "Each call adds a new draft. Change or remove a draft with `review comment edit <draft-id>` or `review comment delete <draft-id>`.",
          options: withKeyOrder(
            {
              line: {
                description: "Line of the comment, or the last line of a range",
                max: Number.MAX_SAFE_INTEGER,
                min: 1,
                required: true,
                type: "integer",
              },
              side: {
                default: "RIGHT",
                description: "RIGHT for the new file, LEFT for the old file",
                type: "enum",
                values: ["RIGHT", "LEFT"],
              },
              "start-line": {
                description: "First line of a range. Every line of the range must be in the diff",
                max: Number.MAX_SAFE_INTEGER,
                min: 1,
                type: "integer",
              },
              ...commentBodyOptions,
            },
            ["line", "start-line", "side"],
          ),
          positionals: [{ description: "File path in the PR", name: "path", required: true }],
          run: async ({ positionals, options }, ctx) => {
            const { threadId, target, review } = await loadReview(ctx);
            const anchor = {
              line: options.line,
              path: positionals.path,
              side: options.side,
              startLine: options["start-line"] ?? null,
            } as const;
            const created = await deps.review.createCommentDraft(threadId, target.ref, review, {
              anchor,
              readBody: async () =>
                withAttachments(
                  await readBody(target.hostId, options, ctx),
                  await uploadAttachments(target, options.attach, ctx),
                ),
              source: "agent",
            });
            if (created.kind === "error") {
              throw new PluginCliError(created.message, {
                hint:
                  created.reason === "commit"
                    ? "Submit or delete those drafts first: in the Files sub-tab of the PR tab, or with `bb github-insight review comment delete <draft-id>`."
                    : undefined,
              });
            }
            return { exitCode: 0, stdout: `Saved comment draft ${created.draftId}\n` };
          },
          summary: "Save a comment draft on a line of this thread's PR. Never posts to GitHub.",
        }),
        "review comment delete": cliCommand({
          positionals: [draftIdPositional],
          run: async ({ positionals }, ctx) => {
            const draftId = positionals["draft-id"];
            const { threadId, target } = await loadTarget(ctx);
            const deleted = await deps.review.deleteCommentDraft(threadId, target.ref, draftId);
            if (!deleted) {
              throw unknownCommentDraft(draftId);
            }
            return { exitCode: 0, stdout: `Deleted comment draft ${draftId}\n` };
          },
          summary: "Delete a comment draft. Never posts to GitHub.",
        }),
        "review comment edit": cliCommand({
          constraints: commentBodyConstraints,
          description:
            "With only --attach, the screenshots go below the current text. With --body or --body-file, the new text replaces the old one, screenshots included.",
          options: commentBodyOptions,
          positionals: [draftIdPositional],
          run: async ({ positionals, options }, ctx) => {
            const draftId = positionals["draft-id"];
            const { threadId, target } = await loadTarget(ctx);
            const current = await deps.review.commentDraft(target.ref, draftId);
            if (current === null) {
              throw unknownCommentDraft(draftId);
            }
            const replacesText = options.body !== undefined || options["body-file"] !== undefined;
            const text = replacesText ? await readBody(target.hostId, options, ctx) : current.body;
            const body = withAttachments(
              text,
              await uploadAttachments(target, options.attach, ctx),
            );
            if (body.trim() === "") {
              throw new PluginCliError("Comment is empty");
            }
            const edited = await deps.review.editCommentDraft(threadId, target.ref, draftId, {
              body,
              source: "agent",
              updatedAt: deps.now(),
            });
            if (!edited) {
              throw unknownCommentDraft(draftId);
            }
            return { exitCode: 0, stdout: `Updated comment draft ${draftId}\n` };
          },
          summary:
            "Replace the text of a comment draft, or add screenshots to it. Keeps its line and commit. Never posts to GitHub.",
        }),
        "review draft": cliCommand({
          constraints: [{ kind: "exactly-one", options: ["body", "body-file"] }],
          options: bodyOptions,
          positionals: [
            {
              description: "Review thread id from `review list`",
              name: "thread-id",
              required: true,
            },
          ],
          run: async ({ positionals, options }, ctx) => {
            const reviewThreadId = positionals["thread-id"];
            const { threadId, target, allThreadsRead, review } = await loadReview(ctx);
            const thread = findThread(review.threads, reviewThreadId);
            if (thread === undefined) {
              throw new PluginCliError(`Unknown review thread: ${reviewThreadId}`, {
                hint: allThreadsRead
                  ? "Run `bb github-insight review list` for the thread ids."
                  : `Only the first ${MAX_THREAD_PAGES} pages of review threads were read.`,
              });
            }
            if (thread.resolved) {
              throw new PluginCliError(`Review thread ${reviewThreadId} is resolved`);
            }
            const body = await readBody(target.hostId, options, ctx);
            if (body.trim() === "") {
              throw new PluginCliError("Draft is empty");
            }
            await deps.review.saveDraft(threadId, target.ref, reviewThreadId, {
              body,
              source: "agent",
              updatedAt: deps.now(),
            });
            return { exitCode: 0, stdout: `Saved draft for ${reviewThreadId}\n` };
          },
          summary: "Save a draft reply for a review thread. Never posts to GitHub.",
        }),
        "review list": cliCommand({
          options: { json: { description: "Print JSON", type: "boolean" } },
          run: async ({ options }, ctx) => {
            const { review } = await loadReview(ctx);
            const threads = reviewListEntries(review.threads, review.drafts);
            const comments = reviewCommentEntries(review.commentDrafts);
            if (options.json) {
              const summary = review.summaryDraft?.body ?? null;
              return {
                exitCode: 0,
                stdout: formatReviewListJson(threads, comments, summary),
              };
            }
            const drafts = formatReviewDrafts(comments, review.summaryDraft);
            return {
              exitCode: 0,
              stdout:
                drafts === ""
                  ? formatReviewList(threads)
                  : `${formatReviewList(threads)}\n${drafts}`,
            };
          },
          summary:
            "List the unresolved review threads of this thread's PR, the comment drafts, and the summary draft",
        }),
        "review summary": cliCommand({
          constraints: [{ kind: "exactly-one", options: ["body", "body-file"] }],
          options: bodyOptions,
          run: async ({ options }, ctx) => {
            const { threadId, target } = await loadReview(ctx);
            const body = await readBody(target.hostId, options, ctx);
            if (body.trim() === "") {
              throw new PluginCliError("Summary is empty");
            }
            await deps.review.saveSummaryDraft(threadId, target.ref, {
              body,
              source: "agent",
              updatedAt: deps.now(),
            });
            return { exitCode: 0, stdout: "Saved summary draft\n" };
          },
          summary:
            "Save the review summary draft of this thread's PR. Replaces the old one. Never posts to GitHub.",
        }),
      },
      [
        "queue list",
        "review list",
        "review draft",
        "review comment",
        "review comment edit",
        "review comment delete",
        "review summary",
      ],
    ),
    name: "github-insight",
    summary: "Review threads of this thread's pull request, and the review queue",
  });
};
