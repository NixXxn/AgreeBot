import type { UserActivity } from './graviaClient';
import type { PipelineProfile } from './config';

export const CRYPTO_5M_SLUG_RE = /updown-5m/i;

/** Match markets: `cs2-…` slugs, or long-term CS / Counter-Strike titles. */
export const CS2_SLUG_RE =
    /(?:^cs2[-_])|(?:counter[-_\s]?strike)|(?:\bcs[\s:_-]?2\b)|(?:\bcsgo\b)/i;

export type ActivityCadence = {
    tradeCount: number;
    activeDays: number;
    tradesPerDay: number;
    lookbackDays: number;
};

export type BothSidesResult = {
    betsBothSides: boolean;
    dualSidedMarkets: number;
    sampleConditionIds: string[];
};

export function activitySlug(activity: UserActivity): string {
    return activity.slug || activity.market?.slug || '';
}

export function activityUsd(activity: UserActivity): number {
    const raw = activity.amount_usd;
    if (typeof raw === 'number' && Number.isFinite(raw)) return Math.abs(raw);
    if (typeof raw === 'string' && raw.trim()) {
        const n = parseFloat(raw);
        if (Number.isFinite(n)) return Math.abs(n);
    }
    const size = typeof activity.size === 'number' ? activity.size : parseFloat(String(activity.size ?? ''));
    const price =
        typeof activity.price === 'number' ? activity.price : parseFloat(String(activity.price ?? ''));
    if (Number.isFinite(size) && Number.isFinite(price) && size > 0 && price > 0) {
        return Math.abs(size * price);
    }
    return 0;
}

export function meetsMinPosition(activity: UserActivity, minPositionUsd: number): boolean {
    if (!(minPositionUsd > 0)) return true;
    return activityUsd(activity) >= minPositionUsd;
}

/** True when the activity is a crypto up/down 5m market trade. */
export function isCrypto5mTrade(activity: UserActivity): boolean {
    const type = (activity.type || 'trade').toLowerCase();
    if (type && type !== 'trade') return false;
    return CRYPTO_5M_SLUG_RE.test(activitySlug(activity));
}

/** True when the activity is an esports Counter-Strike 2 market trade. */
export function isCs2Trade(activity: UserActivity): boolean {
    const type = (activity.type || 'trade').toLowerCase();
    if (type && type !== 'trade') return false;
    const slug = activitySlug(activity);
    if (CS2_SLUG_RE.test(slug)) return true;
    const title = activity.market?.question || activity.title || '';
    return CS2_SLUG_RE.test(title);
}

export function isProfileTrade(activity: UserActivity, profile: PipelineProfile): boolean {
    return profile === 'cs2' ? isCs2Trade(activity) : isCrypto5mTrade(activity);
}

export function activityUtcDay(isoOrMs: string | number | undefined): string | null {
    if (isoOrMs === undefined || isoOrMs === null) return null;
    const d = typeof isoOrMs === 'number' ? new Date(isoOrMs) : new Date(isoOrMs);
    if (Number.isNaN(d.getTime())) return null;
    return d.toISOString().slice(0, 10);
}

/**
 * Count profile trades (meeting min position) and distinct UTC days in the lookback window.
 */
export function measureActivityCadence(
    activities: UserActivity[],
    lookbackDays: number,
    now = new Date(),
    opts: {
        profile?: PipelineProfile;
        minPositionUsd?: number;
        isTrade?: (a: UserActivity) => boolean;
    } = {}
): ActivityCadence {
    const profile = opts.profile ?? 'crypto_5m';
    const minPositionUsd = opts.minPositionUsd ?? 0;
    const isTrade = opts.isTrade ?? ((a: UserActivity) => isProfileTrade(a, profile));
    const cutoff = now.getTime() - lookbackDays * 86_400_000;
    const days = new Set<string>();
    let tradeCount = 0;

    for (const a of activities) {
        if (!isTrade(a)) continue;
        if (!meetsMinPosition(a, minPositionUsd)) continue;
        const ts = a.timestamp ? Date.parse(a.timestamp) : NaN;
        if (!Number.isFinite(ts) || ts < cutoff) continue;
        tradeCount += 1;
        const day = activityUtcDay(a.timestamp);
        if (day) days.add(day);
    }

    return {
        tradeCount,
        activeDays: days.size,
        tradesPerDay: tradeCount / Math.max(lookbackDays, 1),
        lookbackDays,
    };
}

/**
 * Detect traders who bought more than one distinct outcome in the same market.
 * Uses condition_id + outcome (or token_id as fallback).
 */
export function detectBothSidesBetting(
    activities: UserActivity[],
    opts: {
        profile?: PipelineProfile;
        minPositionUsd?: number;
        isTrade?: (a: UserActivity) => boolean;
    } = {}
): BothSidesResult {
    const profile = opts.profile ?? 'crypto_5m';
    const minPositionUsd = opts.minPositionUsd ?? 0;
    const isTrade = opts.isTrade ?? ((a: UserActivity) => isProfileTrade(a, profile));
    const byMarket = new Map<string, Set<string>>();

    for (const a of activities) {
        if (!isTrade(a)) continue;
        if (!meetsMinPosition(a, minPositionUsd)) continue;
        const side = (a.side || 'BUY').toUpperCase();
        // Selling one side is fine; buying both outcomes is the hedge/spam pattern we reject.
        if (side === 'SELL') continue;

        const conditionId = (
            a.condition_id ||
            a.market?.condition_id ||
            ''
        ).toLowerCase();
        if (!conditionId) continue;

        const outcomeKey = (a.outcome || a.token_id || '').toString().toLowerCase();
        if (!outcomeKey) continue;

        let set = byMarket.get(conditionId);
        if (!set) {
            set = new Set();
            byMarket.set(conditionId, set);
        }
        set.add(outcomeKey);
    }

    const dual: string[] = [];
    for (const [cid, outcomes] of byMarket) {
        if (outcomes.size >= 2) dual.push(cid);
    }

    return {
        betsBothSides: dual.length > 0,
        dualSidedMarkets: dual.length,
        sampleConditionIds: dual.slice(0, 5),
    };
}

export function computeRoi(pnlTotal: number, volumeBuy: number, volumeTotal: number): number {
    const denom = volumeBuy > 0 ? volumeBuy : volumeTotal;
    if (!(denom > 0)) return 0;
    return pnlTotal / denom;
}

export type GateInput = {
    pnlTotal: number;
    roi: number;
    winRate: number | null;
    volumeTotal: number;
    cadence: ActivityCadence;
    betsBothSides: boolean;
    minRoi: number;
    minWinRate: number;
    minVolumeUsd: number;
    minTradesPerDay: number;
    minActiveDaysPerWeek: number;
    /** When > 0, require at least one qualifying trade at/above this size. */
    minPositionUsd?: number;
};

export type GateResult = {
    pass: boolean;
    reasons: string[];
};

/**
 * CS2 inclusion: at least one Counter-Strike trade at/above the minimum
 * position, and no buying both outcomes in the same market.
 * Crypto-style ROI / win-rate / trades-per-day gates are not applied here.
 */
export function evaluateCs2Activity(input: {
    tradeCount: number;
    betsBothSides: boolean;
    minPositionUsd: number;
}): GateResult {
    const reasons: string[] = [];
    if (input.tradeCount < 1) {
        reasons.push(`no_cs2_trades_above_${input.minPositionUsd}_usd`);
    }
    if (input.betsBothSides) reasons.push('bets_both_sides');
    return { pass: reasons.length === 0, reasons };
}

export function evaluateGates(input: GateInput): GateResult {
    const reasons: string[] = [];

    if (!(input.pnlTotal > 0)) reasons.push('non_positive_30d_pnl');
    if (!(input.roi >= input.minRoi)) reasons.push(`roi_below_${input.minRoi}`);
    if (input.winRate === null || !(input.winRate >= input.minWinRate)) {
        reasons.push(`win_rate_below_${input.minWinRate}`);
    }
    if (!(input.volumeTotal >= input.minVolumeUsd)) reasons.push('volume_too_low');
    if (!(input.cadence.tradesPerDay >= input.minTradesPerDay)) {
        reasons.push('trades_per_day_too_low');
    }
    if (!(input.cadence.activeDays >= input.minActiveDaysPerWeek)) {
        reasons.push('active_days_too_low');
    }
    if (input.betsBothSides) reasons.push('bets_both_sides');
    if ((input.minPositionUsd ?? 0) > 0 && input.cadence.tradeCount < 1) {
        reasons.push(`no_trades_above_${input.minPositionUsd}_usd`);
    }

    return { pass: reasons.length === 0, reasons };
}
