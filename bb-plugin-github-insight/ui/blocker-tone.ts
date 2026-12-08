import type { Blocker } from "../core/blockers";

const TONE: Record<Blocker["code"], string> = {
  behind: "text-attention",
  blocked: "text-attention",
  changes_requested: "text-destructive",
  checks_cancelled: "text-muted-foreground",
  checks_failed: "text-destructive",
  checks_running: "text-attention",
  checks_waiting: "text-attention",
  conflicts: "text-destructive",
  draft: "text-muted-foreground",
  review_required: "text-attention",
  unresolved_threads: "text-attention",
};

export const blockerTone = function blockerTone(code: Blocker["code"]): string {
  return TONE[code];
};
