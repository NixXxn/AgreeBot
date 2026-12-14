/** Same failure reasons wait longer each time, then sit out for a week. */
export const FAILURE_BACKOFF_STEPS_MS = [
    15 * 60 * 1000,
    60 * 60 * 1000,
    6 * 60 * 60 * 1000,
    24 * 60 * 60 * 1000,
    7 * 24 * 60 * 60 * 1000,
] as const;

/** Wallets rejected by the old CS2-only gate should be scored again as esports. */
export function isStaleEsportsGate(signature?: string | null): boolean {
    if (!signature) return false;
    return signature.split('|').some((part) => part.startsWith('no_cs2_trades_above_'));
}

export function failureSignature(reasons: string[]): string {
    return [...reasons].filter(Boolean).sort().join('|');
}

export function failureBackoffMs(streak: number): number {
    if (!(streak > 0)) return 0;
    const index = Math.min(streak, FAILURE_BACKOFF_STEPS_MS.length) - 1;
    return FAILURE_BACKOFF_STEPS_MS[index];
}

export function nextFailureState(
    prev: { failStreak?: number; failSignature?: string } | undefined,
    reasons: string[]
): { failStreak: number; failSignature: string; backoffMs: number } {
    const signature = failureSignature(reasons);
    const same = signature.length > 0 && signature === (prev?.failSignature || '');
    const failStreak = same ? Math.max(prev?.failStreak || 0, 0) + 1 : 1;
    return { failStreak, failSignature: signature, backoffMs: failureBackoffMs(failStreak) };
}

function timeMs(value: Date | string | number | null | undefined): number | null {
    if (value == null || value === '') return null;
    const ms = value instanceof Date ? value.getTime() : new Date(value).getTime();
    return Number.isFinite(ms) ? ms : null;
}

/**
 * A passing wallet waits out the cache window.
 * A failing wallet waits until nextEvalAt. Legacy failures with no nextEvalAt stay due once,
 * so the following save can record a backoff.
 */
export function isEvaluationDue(input: {
    evaluatedAt?: Date | string | number | null;
    pass?: boolean | null;
    nextEvalAt?: Date | string | number | null;
    failSignature?: string | null;
    now: number;
    passCacheMs: number;
}): boolean {
    if (isStaleEsportsGate(input.failSignature)) return true;
    const nextEvalAt = timeMs(input.nextEvalAt);
    if (nextEvalAt != null) return input.now >= nextEvalAt;

    const evaluatedAt = timeMs(input.evaluatedAt);
    if (evaluatedAt == null) return true;
    if (input.pass === false) return true;
    return input.now - evaluatedAt >= input.passCacheMs;
}
