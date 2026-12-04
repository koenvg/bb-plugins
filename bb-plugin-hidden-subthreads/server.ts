import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { HIDDEN_SUBTHREADS_TAG, rpcContract } from "./contract";
import { resolveHiddenSubthreadsByParent } from "./model";
import type { ServerThread } from "./model";

export type { rpcContract } from "./contract";

const PAGE_SIZE = 100;

const listActiveThreadsWithHidden = async (
  threads: BbPluginApi["sdk"]["threads"],
): Promise<ServerThread[]> => {
  const byId = new Map<string, ServerThread>();
  const pages = async function* pages() {
    for (let offset = 0; ; offset += PAGE_SIZE) {
      yield threads.list({
        archived: false,
        includeHidden: true,
        limit: PAGE_SIZE,
        offset,
      });
    }
  };
  for await (const page of pages()) {
    for (const thread of page) {
      if (thread.archivedAt === null) {
        byId.set(thread.id, thread);
      }
    }
    if (page.length < PAGE_SIZE) {
      break;
    }
  }
  return [...byId.values()];
};

export default function hiddenSubthreads(bb: BbPluginApi): void {
  const invalidate = (): void => {
    bb.rpc.experimental_invalidate([HIDDEN_SUBTHREADS_TAG]);
  };

  bb.rpc.register(rpcContract, {
    async listHiddenSubthreads() {
      const threads = await listActiveThreadsWithHidden(bb.sdk.threads);
      return {
        byParent: resolveHiddenSubthreadsByParent(threads),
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
