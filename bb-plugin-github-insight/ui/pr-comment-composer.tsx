import { useId, useRef, useState } from "react";
import { useRpc } from "@get-bb/plugin-sdk/app";
import type { ActionResult, rpcContract } from "../contract";
import { cn } from "@/lib/utils";
import { PRIMARY_BUTTON, TEXTAREA } from "./controls";
import { messageOf } from "./error-message";

export const PrCommentComposer = ({
  threadId,
  prNodeId,
  onPosted,
}: {
  threadId: string;
  prNodeId: string;
  onPosted: () => Promise<void>;
}) => {
  const rpc = useRpc<typeof rpcContract>();
  const [body, setBody] = useState("");
  const [posting, setPosting] = useState(false);
  const [postError, setPostError] = useState<string | null>(null);
  const inFlight = useRef(false);
  const errorId = useId();

  const post = async function post() {
    if (inFlight.current || body.trim() === "") {
      return;
    }
    inFlight.current = true;
    setPosting(true);
    setPostError(null);
    const result = await rpc
      .call("addPrComment", { body, prNodeId, threadId })
      .catch((error: unknown): ActionResult => ({ kind: "error", message: messageOf(error) }));
    if (result.kind === "ok") {
      setBody("");
      await onPosted();
    } else {
      setPostError(result.message);
    }
    inFlight.current = false;
    setPosting(false);
  };

  return (
    <div className="flex flex-col gap-1.5">
      <textarea
        aria-label="Comment"
        aria-describedby={postError === null ? undefined : errorId}
        className={TEXTAREA}
        placeholder="Add a comment"
        value={body}
        disabled={posting}
        onChange={(event) => setBody(event.target.value)}
      />
      {postError !== null && (
        <p id={errorId} role="alert" className="break-words text-xs text-destructive">
          {postError}
        </p>
      )}
      <button
        type="button"
        className={cn(PRIMARY_BUTTON, "self-end")}
        disabled={posting || body.trim() === ""}
        onClick={() => {
          post();
        }}
      >
        {posting ? "Commenting…" : "Comment"}
      </button>
    </div>
  );
};
