const SUMMARY_WRITTEN_CHANNEL = "github-insight.summary-written";

export const announceSummaryWritten = function announceSummaryWritten(threadId: string): void {
  const channel = new BroadcastChannel(SUMMARY_WRITTEN_CHANNEL);
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- BroadcastChannel.postMessage accepts exactly one argument.
  channel.postMessage({ threadId });
  channel.close();
};
