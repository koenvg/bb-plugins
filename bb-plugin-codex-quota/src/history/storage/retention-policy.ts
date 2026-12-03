// Pure browser-safe retention cutoffs shared by SQLite storage, summary cache, and UI reports.
export const compactRetentionCutoff = function compactRetentionCutoff(now: number): string {
  const today = new Date(now);
  const day = today.getUTCDate();
  const month = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - 3, 1));
  const last = new Date(Date.UTC(month.getUTCFullYear(), month.getUTCMonth() + 1, 0)).getUTCDate();
  month.setUTCDate(Math.min(day, last) - 9);
  return month.toISOString();
};

export const retentionCutoffs = function retentionCutoffs(now: number) {
  return {
    compact: compactRetentionCutoff(now),
    detail: new Date(now - 45 * 86_400_000).toISOString(),
  };
};
