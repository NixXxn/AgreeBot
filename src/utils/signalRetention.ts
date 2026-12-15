/** Skipped / not-entered rows kept on the Trades list. Entered rows are never dropped. */
export const UNENTERED_TRADE_LIMIT = 200;

export type TrackedSignal = {
    entered?: boolean;
    paper?: boolean;
    createdAt?: number;
};

/** All entered signals, plus the newest unentered ones. */
export function retainTrackedSignals<T extends TrackedSignal>(
    signals: T[],
    unenteredLimit = UNENTERED_TRADE_LIMIT
): T[] {
    const entered = signals.filter((s) => Boolean(s.entered));
    const unentered = signals
        .filter((s) => !s.entered)
        .sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0))
        .slice(0, Math.max(0, unenteredLimit));
    return [...entered, ...unentered].sort(
        (a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0)
    );
}

/** Apply the cap separately to the paper ledger and the live ledger. */
export function retainTrackedSignalsByLedger<T extends TrackedSignal>(
    signals: T[],
    unenteredLimit = UNENTERED_TRADE_LIMIT
): T[] {
    const paper = signals.filter((s) => Boolean(s.paper));
    const live = signals.filter((s) => !s.paper);
    return [
        ...retainTrackedSignals(paper, unenteredLimit),
        ...retainTrackedSignals(live, unenteredLimit),
    ].sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0));
}
