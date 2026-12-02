import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { HIDDEN_SUBTHREADS_TAG, rpcContract } from "./contract";
import { fromServerThread, resolveHiddenSubthreadsByParent } from "./model";

export type { rpcContract } from "./contract";

export default function hiddenSubthreads(bb: BbPluginApi): void {
  const invalidate = (): void => {
    bb.rpc.experimental_invalidate([HIDDEN_SUBTHREADS_TAG]);
  };

  bb.rpc.register(rpcContract, {
    async listHiddenSubthreads() {
      const threads = await bb.sdk.threads.list({ archived: false, includeHidden: true });
      return {
        byParent: resolveHiddenSubthreadsByParent(threads.map(fromServerThread)),
      };
    },
  });

  const invalidateIfHidden = ({ thread }: { thread: { visibility: string } }): void => {
    if (thread.visibility === "hidden") {
      invalidate();
    }
  };

  bb.events.on("thread.created", invalidateIfHidden);
  bb.events.on("thread.active", invalidateIfHidden);
  bb.events.on("thread.idle", invalidateIfHidden);
  bb.events.on("thread.failed", invalidateIfHidden);
  bb.events.on("thread.archived", invalidate);
  bb.events.on("thread.unarchived", invalidate);
  bb.events.on("thread.deleted", invalidate);
  bb.events.on("experimental_thread.parentChanged", invalidate);
  bb.events.on("message.queued", invalidate);
  bb.events.on("message.dispatched", invalidate);
  bb.events.on("message.cancelled", invalidate);
}
