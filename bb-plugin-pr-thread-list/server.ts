import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { rpcContract } from "./contract";
import { registerSnoozes } from "./snoozes";
import { listSummaries } from "./summaries";
import { SUMMARIES_CHANGED_CHANNEL, watchSummaries } from "./summary-watch";

export type { rpcContract } from "./contract";

export default function plugin(bb: BbPluginApi): void {
  bb.rpc.register(rpcContract, {
    listSummaries: () => listSummaries(bb.sdk),
    ...registerSnoozes(bb),
  });
  bb.background.service("summary-watch", {
    start: (signal) =>
      watchSummaries({
        onChange: () => bb.realtime.publish(SUMMARIES_CHANGED_CHANNEL, {}),
        read: () => listSummaries(bb.sdk),
        signal,
      }),
  });
}
