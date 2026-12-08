import { useEffect, useState } from "react";
import {
  experimental_NewThreadComposer as NewThreadComposer,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import type { NewThreadComposerProps, NewThreadRequest } from "@get-bb/plugin-sdk/app";
import type { LinkedQueuePr, ReviewQueueView, rpcContract } from "../contract";
import { buildReviewPrompt } from "../core/review-prompt";
import { messageOf } from "./error-message";
import { ErrorAlert, Notice, PageHeader } from "./feedback";
import { LIST_ROUTE, usePullRequestsNavigation } from "./pull-requests-routes";
import type { PullRequestsRoute } from "./pull-requests-routes";
import type { ReviewQueueState } from "./use-review-queue";

type ReviewEnvironment = NewThreadComposerProps["defaultEnvironment"];

// bb drops a host seed that has no hostId and falls back to the project checkout.
const reviewEnvironment = function reviewEnvironment(hostId: string | null): ReviewEnvironment {
  if (hostId === null) {
    return undefined;
  }
  return {
    hostId,
    type: "host",
    workspace: { baseBranch: { kind: "default" }, type: "managed-worktree" },
  };
};

type ReviewSeed =
  | { settled: false }
  | { settled: true; environment: ReviewEnvironment; prompt: string };

const useReviewSeed = function useReviewSeed(pr: LinkedQueuePr, projectId: string): ReviewSeed {
  const rpc = useRpc<typeof rpcContract>();
  const [seed, setSeed] = useState<ReviewSeed>({ settled: false });
  const { number, title, url } = pr;
  useEffect(() => {
    let current = true;
    const readEnvironment = async function readEnvironment(): Promise<ReviewEnvironment> {
      let environment: ReviewEnvironment;
      try {
        const { hostId } = await rpc.call("getPrimaryHost", {});
        environment = reviewEnvironment(hostId);
      } catch {
        environment = undefined;
      }
      return environment;
    };
    const readPrompt = async function readPrompt() {
      try {
        const { prompt } = await rpc.call("getReviewPrompt", { number, projectId, title, url });
        return prompt;
      } catch {
        return buildReviewPrompt({ number, title, url });
      }
    };
    const readSeed = async function readSeed() {
      const [environment, prompt] = await Promise.all([readEnvironment(), readPrompt()]);
      if (current) {
        setSeed({ environment, prompt, settled: true });
      }
    };
    void readSeed();
    return () => {
      current = false;
    };
  }, [rpc, number, projectId, title, url]);
  return seed;
};

type ReviewRoute = Extract<PullRequestsRoute, { kind: "review" }>;

const findReviewRequest = function findReviewRequest(
  view: ReviewQueueView | null,
  route: ReviewRoute,
): LinkedQueuePr | null {
  const repo = route.repo.toLowerCase();
  for (const group of [...(view?.needsReview ?? []), ...(view?.reviewed ?? [])]) {
    if (group.repo.toLowerCase() !== repo) {
      continue;
    }
    const pr = group.prs.find((candidate) => candidate.number === route.number);
    if (pr !== undefined) {
      return pr;
    }
  }
  return null;
};

const ReviewComposer = ({ pr, projectId }: { pr: LinkedQueuePr; projectId: string }) => {
  const rpc = useRpc<typeof rpcContract>();
  const navigation = usePullRequestsNavigation();
  const [submitError, setSubmitError] = useState<string | null>(null);
  const seed = useReviewSeed(pr, projectId);

  const submit = async function submit(request: NewThreadRequest) {
    setSubmitError(null);
    try {
      const { repo, number, title, url } = pr;
      const { threadId } = await rpc.call("startReview", {
        pr: { number, repo, title, url },
        request,
      });
      navigation.toThread(threadId);
    } catch (error) {
      setSubmitError(messageOf(error));
      throw error;
    }
  };

  if (!seed.settled) {
    return <Notice>Loading pull request…</Notice>;
  }

  return (
    <>
      {submitError !== null && <ErrorAlert message={submitError} />}
      <NewThreadComposer
        className="min-h-0 flex-1"
        defaultProjectId={projectId}
        defaultEnvironment={seed.environment}
        initialPrompt={seed.prompt}
        draftKey={`github-insight:review:${pr.repo}#${pr.number}`}
        onSubmit={submit}
      />
    </>
  );
};

export const ReviewComposerPage = ({
  route,
  queue,
}: {
  route: ReviewRoute;
  queue: ReviewQueueState;
}) => {
  const navigation = usePullRequestsNavigation();
  const [latchedPr, setLatchedPr] = useState<LinkedQueuePr | null>(null);
  const pr = latchedPr ?? findReviewRequest(queue.view, route);
  if (latchedPr === null && pr !== null) {
    setLatchedPr(pr);
  }
  let content;
  if (pr === null) {
    content = (
      <Notice>
        {queue.view === null && queue.error === null
          ? "Loading pull request…"
          : "This pull request is not in your review requests"}
      </Notice>
    );
  } else if (pr.projectIds.length === 0) {
    content = <Notice>No bb project for this repository</Notice>;
  } else {
    content = <ReviewComposer pr={pr} projectId={pr.projectIds[0]} />;
  }
  return (
    <div className="flex h-full min-h-0 flex-col gap-3">
      <PageHeader back={() => navigation.go(LIST_ROUTE)}>
        Review {route.repo}
        <span className="font-mono tabular-nums"> #{route.number}</span>
      </PageHeader>
      {content}
    </div>
  );
};
