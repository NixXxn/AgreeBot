import { PIPELINE } from './config';
import {
    collectUserActivities,
    getUserCategoryMetrics,
    pickProfileCategory,
    type UserActivity,
} from './graviaClient';
import {
    detectBothSidesBetting,
    evaluateCs2Activity,
    evaluateGates,
    computeRoi,
    isEsportsTrade,
    measureActivityCadence,
} from './filters';
import type { EvaluationSnapshot } from './models';

export async function evaluateTrader(
    address: string,
    ctx: { esportsConditionIds?: ReadonlySet<string> } = {}
): Promise<EvaluationSnapshot> {
    if (PIPELINE.PROFILE === 'cs2') {
        return evaluateCs2Trader(address, ctx.esportsConditionIds);
    }
    return evaluateCryptoTrader(address);
}

/**
 * Esports list membership is activity, not the crypto 5m scorecard.
 * A wallet qualifies with ≥1 esports trade at or above MIN_POSITION_USD
 * in the lookback window, and without buying both outcomes of one market.
 */
async function evaluateCs2Trader(
    address: string,
    esportsConditionIds?: ReadonlySet<string>
): Promise<EvaluationSnapshot> {
    const wallet = address.toLowerCase();
    const metrics = await getUserCategoryMetrics(wallet, '30d');
    const category = pickProfileCategory(metrics.categories || []);

    const pnl30d = category?.pnl.total ?? 0;
    const volumeBuy = category?.volume.buy ?? 0;
    const volume30d = category?.volume.total ?? 0;
    const winRate = category?.win_rate ?? null;
    const roi = computeRoi(pnl30d, volumeBuy, volume30d);

    const from = new Date(
        Date.now() - PIPELINE.ACTIVITY_LOOKBACK_DAYS * 86_400_000
    ).toISOString();
    const activities = await collectUserActivities(wallet, {
        from,
        types: 'trade',
        maxPages: 8,
    });

    const isTrade = (activity: UserActivity): boolean => {
        if (isEsportsTrade(activity)) return true;
        if (!esportsConditionIds || esportsConditionIds.size === 0) return false;
        const conditionId = (
            activity.condition_id ||
            activity.market?.condition_id ||
            ''
        ).toLowerCase();
        return conditionId.length > 0 && esportsConditionIds.has(conditionId);
    };

    const filterOpts = {
        profile: 'cs2' as const,
        minPositionUsd: PIPELINE.MIN_POSITION_USD,
        isTrade,
    };
    const cadence = measureActivityCadence(
        activities,
        PIPELINE.ACTIVITY_LOOKBACK_DAYS,
        new Date(),
        filterOpts
    );
    const both = detectBothSidesBetting(activities, filterOpts);
    const gate = evaluateCs2Activity({
        tradeCount: cadence.tradeCount,
        betsBothSides: both.betsBothSides,
        minPositionUsd: PIPELINE.MIN_POSITION_USD,
    });

    return {
        evaluatedAt: new Date(),
        pass: gate.pass,
        reasons: gate.reasons,
        pnl30d,
        roi,
        winRate,
        volume30d,
        tradesPerDay: cadence.tradesPerDay,
        activeDays: cadence.activeDays,
        tradeCount7d: cadence.tradeCount,
        betsBothSides: both.betsBothSides,
        dualSidedMarkets: both.dualSidedMarkets,
        categorySlug: category?.slug,
        score: scoreTrader({
            pass: gate.pass,
            roi,
            pnl30d,
            winRate,
            volume30d,
            tradeCount: cadence.tradeCount,
        }),
    };
}

async function evaluateCryptoTrader(address: string): Promise<EvaluationSnapshot> {
    const wallet = address.toLowerCase();
    const metrics = await getUserCategoryMetrics(wallet, '30d');
    const category = pickProfileCategory(metrics.categories || []);

    const pnl30d = category?.pnl.total ?? 0;
    const volumeBuy = category?.volume.buy ?? 0;
    const volume30d = category?.volume.total ?? 0;
    const winRate = category?.win_rate ?? null;
    const roi = computeRoi(pnl30d, volumeBuy, volume30d);

    const emptyCadence = {
        tradeCount: 0,
        activeDays: 0,
        tradesPerDay: 0,
        lookbackDays: PIPELINE.ACTIVITY_LOOKBACK_DAYS,
    };

    // Cheap reject before spending activity pages
    const earlyFail =
        !category ||
        !(pnl30d > 0) ||
        !(roi >= PIPELINE.MIN_ROI) ||
        winRate === null ||
        !(winRate >= PIPELINE.MIN_WIN_RATE) ||
        !(volume30d >= PIPELINE.MIN_VOLUME_USD);

    if (earlyFail) {
        const gate = evaluateGates({
            pnlTotal: pnl30d,
            roi,
            winRate,
            volumeTotal: volume30d,
            cadence: emptyCadence,
            betsBothSides: false,
            minRoi: PIPELINE.MIN_ROI,
            minWinRate: PIPELINE.MIN_WIN_RATE,
            minVolumeUsd: PIPELINE.MIN_VOLUME_USD,
            minTradesPerDay: PIPELINE.MIN_TRADES_PER_DAY,
            minActiveDaysPerWeek: PIPELINE.MIN_ACTIVE_DAYS_PER_WEEK,
            minPositionUsd: PIPELINE.MIN_POSITION_USD,
        });
        const reasons = !category
            ? [`no_${PIPELINE.PROFILE}_category`, ...gate.reasons]
            : gate.reasons.length
              ? gate.reasons
              : ['early_reject'];
        return {
            evaluatedAt: new Date(),
            pass: false,
            reasons,
            pnl30d,
            roi,
            winRate,
            volume30d,
            tradesPerDay: 0,
            activeDays: 0,
            tradeCount7d: 0,
            betsBothSides: false,
            dualSidedMarkets: 0,
            categorySlug: category?.slug,
            score: scoreTrader({ pass: false, roi, pnl30d, winRate, volume30d }),
        };
    }

    const from = new Date(
        Date.now() - PIPELINE.ACTIVITY_LOOKBACK_DAYS * 86_400_000
    ).toISOString();
    const activities = await collectUserActivities(wallet, {
        from,
        types: 'trade',
        maxPages: 8,
    });

    const filterOpts = {
        profile: PIPELINE.PROFILE,
        minPositionUsd: PIPELINE.MIN_POSITION_USD,
    };
    const cadence = measureActivityCadence(
        activities,
        PIPELINE.ACTIVITY_LOOKBACK_DAYS,
        new Date(),
        filterOpts
    );
    const both = detectBothSidesBetting(activities, filterOpts);
    const gate = evaluateGates({
        pnlTotal: pnl30d,
        roi,
        winRate,
        volumeTotal: volume30d,
        cadence,
        betsBothSides: both.betsBothSides,
        minRoi: PIPELINE.MIN_ROI,
        minWinRate: PIPELINE.MIN_WIN_RATE,
        minVolumeUsd: PIPELINE.MIN_VOLUME_USD,
        minTradesPerDay: PIPELINE.MIN_TRADES_PER_DAY,
        minActiveDaysPerWeek: PIPELINE.MIN_ACTIVE_DAYS_PER_WEEK,
        minPositionUsd: PIPELINE.MIN_POSITION_USD,
    });

    return {
        evaluatedAt: new Date(),
        pass: gate.pass,
        reasons: gate.reasons,
        pnl30d,
        roi,
        winRate,
        volume30d,
        tradesPerDay: cadence.tradesPerDay,
        activeDays: cadence.activeDays,
        tradeCount7d: cadence.tradeCount,
        betsBothSides: both.betsBothSides,
        dualSidedMarkets: both.dualSidedMarkets,
        categorySlug: category?.slug,
        score: scoreTrader({
            pass: gate.pass,
            roi,
            pnl30d,
            winRate,
            volume30d,
        }),
    };
}

export function scoreTrader(input: {
    pass: boolean;
    roi: number;
    pnl30d: number;
    winRate: number | null;
    volume30d: number;
    tradeCount?: number;
}): number {
    if (!input.pass) return -1;
    const wr = input.winRate ?? 0;
    const volBoost = Math.log10(Math.max(input.volume30d, 10));
    return (
        input.roi * 100 +
        Math.max(input.pnl30d, 0) * 0.01 +
        wr * 10 +
        volBoost +
        (input.tradeCount ?? 0)
    );
}
