import type { UserActivity } from './graviaClient';
import type { PipelineProfile } from './config';

export const CRYPTO_5M_SLUG_RE = /updown-5m/i;

/** Match markets: `cs2-…` slugs, or long-term CS / Counter-Strike titles. */
export const CS2_SLUG_RE =
    /(?:^cs2[-_])|(?:counter[-_\s]?strike)|(?:\bcs[\s:_-]?2\b)|(?:\bcsgo\b)/i;

/**
 * Esports titles on Polymarket. Short codes (`val`, `lol`, `ow`) only match as a slug token
 * so words like "value" do not qualify.
 */
export const ESPORTS_SLUG_RE =
    /(?:^|[^a-z0-9])(?:cs2|csgo|dota2?|valorant|lol|hok|mlbb|r6siege|rainbow[-_\s]?six|rocket[-_\s]?league|overwatch|pubg|starcraft|sc2|wild[-_\s]?rift|mobile[-_\s]?legends|honor[-_\s]?of[-_\s]?kings|league[-_\s]?of[-_\s]?legends|call[-_\s]?of[-_\s]?duty|counter[-_\s]?strike|esports?|val|ow|cod|r6|fifa)(?:[^a-z0-9]|$)/i;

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

function asFiniteNumber(raw: unknown): number | null {
    if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
    if (typeof raw === 'string' && raw.trim()) {
        const n = parseFloat(raw);
        if (Number.isFinite(n)) return n;
    }
    return null;
}

/** USDC notional. Gravia activities use `value_usdc`; quantity × price is the fallback. */
export function activityUsd(activity: UserActivity): number {
    for (const raw of [activity.value_usdc, activity.amount_usd, activity.usdc_size]) {
        const n = asFiniteNumber(raw);
        if (n != null && n !== 0) return Math.abs(n);
    }
    const size = asFiniteNumber(activity.quantity ?? activity.size);
    const price = asFiniteNumber(activity.price);
    if (size != null && price != null && size > 0 && price > 0) {
        return Math.abs(size * price);
    }
    return 0;
}

export function activityOutcomeKey(activity: UserActivity): string {
    const outcome = activity.outcome;
    if (outcome && typeof outcome === 'object') {
        return (outcome.token_id || outcome.name || '').toString().toLowerCase();
    }
    return (outcome || activity.token_id || '').toString().toLowerCase();
}

export function activityTimeMs(raw: string | number | undefined): number {
    if (raw == null || raw === '') return NaN;
    if (typeof raw === 'number' && Number.isFinite(raw)) {
        return raw > 1e12 ? raw : raw * 1000;
    }
    const parsed = Date.parse(String(raw));
    if (Number.isFinite(parsed)) return parsed;
    const asNum = Number(raw);
    if (Number.isFinite(asNum) && asNum > 0) return asNum > 1e12 ? asNum : asNum * 1000;
    return NaN;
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

function activityTexts(activity: UserActivity): string[] {
    return [
        activitySlug(activity),
        activity.event_slug || activity.market?.event_slug || '',
        activity.market?.question || activity.title || '',
    ].filter((text) => text.length > 0);
}

/** True when the activity is an esports Counter-Strike 2 market trade. */
export function isCs2Trade(activity: UserActivity): boolean {
    const type = (activity.type || 'trade').toLowerCase();
    if (type && type !== 'trade') return false;
    return activityTexts(activity).some((text) => CS2_SLUG_RE.test(text));
}

/** True when the activity is any esports market trade (CS2, LoL, Dota, Valorant, and the rest). */
export function isEsportsTrade(activity: UserActivity): boolean {
    const type = (activity.type || 'trade').toLowerCase();
    if (type && type !== 'trade') return false;
    return activityTexts(activity).some(
        (text) => CS2_SLUG_RE.test(text) || ESPORTS_SLUG_RE.test(text)
    );
}

export function isProfileTrade(activity: UserActivity, profile: PipelineProfile): boolean {
    return profile === 'cs2' ? isEsportsTrade(activity) : isCrypto5mTrade(activity);
}

export function activityUtcDay(isoOrMs: string | number | undefined): string | null {
    const ms = activityTimeMs(isoOrMs);
    if (!Number.isFinite(ms)) return null;
    return new Date(ms).toISOString().slice(0, 10);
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
        const ts = activityTimeMs(a.timestamp);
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

        const outcomeKey = activityOutcomeKey(a);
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
 * Esports inclusion: at least one esports trade at/above the minimum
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
        reasons.push(`no_esports_trades_above_${input.minPositionUsd}_usd`);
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
