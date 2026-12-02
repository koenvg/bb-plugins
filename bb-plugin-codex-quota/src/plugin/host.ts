import { experimental_defineHostEntry } from "@get-bb/plugin-sdk";
import type { ExperimentalHostRpcHandlers } from "@get-bb/plugin-sdk";
import { hostContract, legacyQuotaView } from "../quota/contract.js";
import type { QuotaRead } from "../quota/quota-cache.js";
import { fetchNormalizedQuota } from "../account/feasibility.js";
import { fetchNormalizedActivity } from "../activity/activity-fetch.js";
import { createAccount } from "../account/account.js";
import type { AccountDependencies } from "../account/account.js";
import { createAntigravityAccount } from "../account/antigravity-account.js";
import { readAntigravityQuota } from "../account/antigravity-quota.js";
import { resolvePiAuth } from "../account/pi-auth.js";
import { createHostHistory } from "../history/history-host.js";
import type { HostHistory } from "../history/history-host.js";
import { importUnavailable } from "../history/import/import-contract.js";

// Packaged checks exercise the real SQLite adapter and exact collector asset.
export { openHistoryDatabase } from "../history/storage/history-storage.js";
export { packagedCollectorAsset } from "../history/collection/collector-compatibility.js";
export { upgradeRetainedIdentityStorage } from "../history/storage/identity-storage-upgrade.js";

type Dependencies = AccountDependencies & {
  antigravityRead?: (signal: AbortSignal) => Promise<QuotaRead>;
  history?: HostHistory;
};

export const createQuotaHostEntry = function createQuotaHostEntry(deps: Dependencies) {
  const account = createAccount(deps);
  const antigravity = deps.antigravityRead
    ? createAntigravityAccount({ now: deps.now, read: deps.antigravityRead })
    : null;
  const history = deps.history ?? createHostHistory();
  const observe: ExperimentalHostRpcHandlers<typeof hostContract>["accountObservationV2"] = async (
    { challenge, refresh, includeActivity },
    context,
  ) => {
    const signal = AbortSignal.any([context.signal, context.lifecycle.signal]);
    if (!antigravity) {
      return account.observation(challenge, refresh, includeActivity, signal);
    }
    const [codex, antigravityView] = await Promise.all([
      account.observation(challenge, refresh, includeActivity, signal),
      antigravity.quota(refresh, signal),
    ]);
    return { ...codex, antigravity: antigravityView };
  };
  return experimental_defineHostEntry({
    contract: hostContract,
    dispose: () => {
      account.dispose();
      antigravity?.dispose();
      history.dispose();
    },
    handlers: {
      accountObservation: async ({ challenge, refresh, includeActivity }, context) => {
        const observation = await account.observation(
          challenge,
          refresh,
          includeActivity,
          AbortSignal.any([context.signal, context.lifecycle.signal]),
        );
        return { ...observation, quota: legacyQuotaView(observation.quota) };
      },
      accountObservationV2: observe,
      activity: ({ refresh }, context) =>
        account.activity(
          refresh === true,
          AbortSignal.any([context.signal, context.lifecycle.signal]),
        ),
      calendarReport: (calendar, context) =>
        history.report(calendar, {
          dataDir: context.experimental_paths.dataDir,
          signal: AbortSignal.any([context.signal, context.lifecycle.signal]),
        }),
      collectorControl: ({ action, confirmation }, context) =>
        Promise.try(() =>
          history.control(
            action,
            {
              dataDir: context.experimental_paths.dataDir,
              signal: AbortSignal.any([context.signal, context.lifecycle.signal]),
            },
            confirmation,
          ),
        ),
      collectorMaintenance: (_input, context) =>
        history.repairExisting({
          dataDir: context.experimental_paths.dataDir,
          signal: AbortSignal.any([context.signal, context.lifecycle.signal]),
        }),
      historicalImport: async ({ hostId, command, knownWorkspaces }, context) => {
        const signal = AbortSignal.any([context.signal, context.lifecycle.signal]);
        if (signal.aborted || !history.controlImport) {
          return importUnavailable(signal.aborted ? "selection-changed" : "unsupported");
        }
        const lease =
          command.action === "start" || command.action === "resume"
            ? context.experimental_retainWorker()
            : null;
        try {
          signal.throwIfAborted();
          return await history.controlImport(command, {
            dataDir: context.experimental_paths.dataDir,
            hostId,
            knownWorkspaces,
            signal,
          });
        } finally {
          await lease?.dispose();
        }
      },
      historyReadiness: (input, context) =>
        Promise.try(() =>
          history.read({
            dataDir: context.experimental_paths.dataDir,
            identities: input?.identities,
            signal: AbortSignal.any([context.signal, context.lifecycle.signal]),
          }),
        ),
      ping: () => Promise.resolve({ reachable: true }),
      quota: async ({ refresh }, context) =>
        legacyQuotaView(
          await account.quota(
            refresh === true,
            AbortSignal.any([context.signal, context.lifecycle.signal]),
          ),
        ),
      reportPreparation: ({ identities }, context) =>
        Promise.try(() =>
          history.prepare
            ? history.prepare({
                dataDir: context.experimental_paths.dataDir,
                identities,
                signal: AbortSignal.any([context.signal, context.lifecycle.signal]),
              })
            : { reason: "unsupported" as const, state: "unavailable" as const },
        ),
    },
  });
};

export default createQuotaHostEntry({
  activityRead: fetchNormalizedActivity,
  antigravityRead: readAntigravityQuota,
  auth: resolvePiAuth,
  read: fetchNormalizedQuota,
});
