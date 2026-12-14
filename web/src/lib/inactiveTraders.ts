/** Traders with no trade in this window are inactive. */
export const INACTIVE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

export type TraderActivityStatus = 'active' | 'inactive' | 'unknown';

/**
 * A windowed activity page: at least one row means they traded in the window.
 * `null` means the lookup failed, so the wallet should be kept.
 */
export function classifyActivityPage(rowCount: number | null): TraderActivityStatus {
  if (rowCount == null) return 'unknown';
  return rowCount > 0 ? 'active' : 'inactive';
}

/** Unix seconds or milliseconds → inactive when the last trade is outside the window. */
export function traderActivityStatus(
  lastTrade: number | null,
  nowMs = Date.now(),
  windowMs = INACTIVE_WINDOW_MS
): TraderActivityStatus {
  if (lastTrade == null) return 'unknown';
  if (!(lastTrade > 0)) return 'inactive';
  const lastMs = lastTrade > 1e12 ? lastTrade : lastTrade * 1000;
  return nowMs - lastMs <= windowMs ? 'active' : 'inactive';
}
