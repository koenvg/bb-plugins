import { abortable } from "../activity/activity-cancellation.js";
import { QuotaCache } from "../quota/quota-cache.js";
import type { QuotaRead, QuotaReason, QuotaView } from "../quota/quota-cache.js";
import { ANTIGRAVITY_CLI_TIMEOUT_MS } from "./antigravity-quota.js";

const LOCAL_IDENTITY = "antigravity-local";
// Live `antigravity -p "/usage"` calls take 10-13s.
const READ_TIMEOUT_MS = ANTIGRAVITY_CLI_TIMEOUT_MS + 2_000;

export interface AntigravityAccountDependencies {
  now?: () => number;
  read: (signal: AbortSignal) => Promise<QuotaRead>;
}

const unavailable = (reason: QuotaReason): QuotaView => ({
  reason,
  snapshot: null,
  state: "unavailable",
});

export const createAntigravityAccount = function createAntigravityAccount(
  deps: AntigravityAccountDependencies,
) {
  const cache = new QuotaCache(deps.now);
  const lifecycle = new AbortController();
  const readSignal = (request: AbortSignal) =>
    AbortSignal.any([request, lifecycle.signal, AbortSignal.timeout(READ_TIMEOUT_MS)]);

  return {
    dispose() {
      lifecycle.abort();
      cache.invalidate();
    },
    async quota(refresh: boolean, request: AbortSignal): Promise<QuotaView> {
      const signal = readSignal(request);
      if (signal.aborted) {
        return unavailable("selection-changed");
      }
      return abortable(
        cache.read(
          LOCAL_IDENTITY,
          () => deps.read(signal),
          async () => LOCAL_IDENTITY,
          refresh,
          signal,
        ),
        signal,
        unavailable("selection-changed"),
      );
    },
  };
};
