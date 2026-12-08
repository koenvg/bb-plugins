import { useEffect, useState } from "react";
import {
  experimental_NewThreadComposer as NewThreadComposer,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import type { NewThreadRequest } from "@get-bb/plugin-sdk/app";
import type { ReviewPrompts, rpcContract } from "../contract";
import { messageOf } from "./error-message";
import { BUTTON_CLASS, ErrorAlert, Notice, PageHeader } from "./feedback";
import { LIST_ROUTE, usePullRequestsNavigation } from "./pull-requests-routes";
import type { PullRequestsRoute } from "./pull-requests-routes";

const PROMPTS_ROUTE: PullRequestsRoute = { kind: "prompts" };

const PLACEHOLDER_HINT = "{number}, {title}, and {url} become the PR's number, title, and URL.";

const useReviewPrompts = function useReviewPrompts() {
  const rpc = useRpc<typeof rpcContract>();
  const [prompts, setPrompts] = useState<ReviewPrompts | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let current = true;
    const load = async function load() {
      try {
        const result = await rpc.call("listReviewPrompts", {});
        if (current) {
          setPrompts(result);
        }
      } catch (loadError) {
        if (current) {
          setError(messageOf(loadError));
        }
      }
    };
    void load();
    return () => {
      current = false;
    };
  }, [rpc]);
  const save = async function save(projectId: string, prompt: string | null) {
    setPrompts(await rpc.call("saveReviewPrompt", { projectId, prompt }));
  };
  return { error, prompts, save, setError };
};

export const ReviewPromptsPage = () => {
  const navigation = usePullRequestsNavigation();
  const { error, prompts, save, setError } = useReviewPrompts();
  const [resetting, setResetting] = useState<string | null>(null);

  const reset = async function reset(projectId: string) {
    setResetting(projectId);
    setError(null);
    const failure = await save(projectId, null).then(
      () => null,
      (resetError: unknown) => messageOf(resetError),
    );
    setResetting(null);
    setError(failure);
  };

  return (
    <div className="flex flex-col gap-3">
      <PageHeader back={() => navigation.go(LIST_ROUTE)}>Review prompts</PageHeader>
      <p className="text-xs text-muted-foreground">
        Start review uses the prompt of the PR&apos;s project. A project without its own prompt uses
        the default from Settings. {PLACEHOLDER_HINT}
      </p>
      {error !== null && <ErrorAlert message={error} />}
      {prompts === null ? (
        error === null && <Notice>Loading projects…</Notice>
      ) : (
        <ul
          aria-label="Projects"
          className="divide-y divide-border rounded-lg border border-border"
        >
          {prompts.projects.map((project) => (
            <li
              key={project.id}
              aria-label={project.name}
              className="flex min-w-0 items-center gap-2 px-3 py-2"
            >
              <span className="min-w-0 flex-1 truncate text-sm">{project.name}</span>
              <span className="text-xs text-muted-foreground">
                {project.prompt === null ? "Default" : "Custom"}
              </span>
              {project.prompt !== null && (
                <button
                  type="button"
                  className={BUTTON_CLASS}
                  disabled={resetting !== null}
                  aria-label={`Use default prompt for ${project.name}`}
                  onClick={() => {
                    reset(project.id);
                  }}
                >
                  {resetting === project.id ? "Saving…" : "Use default"}
                </button>
              )}
              <button
                type="button"
                className={BUTTON_CLASS}
                aria-label={`Edit prompt for ${project.name}`}
                onClick={() => navigation.go({ kind: "prompt", projectId: project.id })}
              >
                Edit
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
};

const promptText = function promptText(request: NewThreadRequest): string {
  if (request.input.some((part) => part.type !== "text")) {
    throw new Error("A review prompt can only hold text");
  }
  return request.input.map((part) => (part.type === "text" ? part.text : "")).join("");
};

export const ReviewPromptEditorPage = ({ projectId }: { projectId: string }) => {
  const navigation = usePullRequestsNavigation();
  const { error, prompts, save, setError } = useReviewPrompts();
  const project = prompts?.projects.find((candidate) => candidate.id === projectId) ?? null;

  const saveRequest = async function saveRequest(request: NewThreadRequest) {
    if (!prompts?.projects.some((candidate) => candidate.id === request.projectId)) {
      throw new Error("Pick a project for this prompt");
    }
    await save(request.projectId, promptText(request));
  };

  const submit = async function submit(request: NewThreadRequest) {
    setError(null);
    const failure = await saveRequest(request).then(
      () => null,
      (saveError: unknown) => saveError,
    );
    if (failure !== null) {
      setError(messageOf(failure));
      throw failure;
    }
    navigation.go(PROMPTS_ROUTE);
  };

  let content;
  if (prompts === null) {
    content = error === null && <Notice>Loading prompt…</Notice>;
  } else if (project === null) {
    content = <Notice>This project is not in bb</Notice>;
  } else {
    content = (
      <NewThreadComposer
        className="min-h-0 flex-1"
        defaultProjectId={project.id}
        initialPrompt={project.prompt ?? prompts.defaultPrompt}
        placeholder="Review prompt for this project"
        draftKey={`github-insight:review-prompt:${project.id}`}
        onSubmit={submit}
      />
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col gap-3">
      <PageHeader back={() => navigation.go(PROMPTS_ROUTE)}>
        Review prompt{project === null ? "" : ` · ${project.name}`}
      </PageHeader>
      <p className="text-xs text-muted-foreground">
        Send saves the prompt for the selected project. It does not start a thread.{" "}
        {PLACEHOLDER_HINT}
      </p>
      {error !== null && <ErrorAlert message={error} />}
      {content}
    </div>
  );
};
