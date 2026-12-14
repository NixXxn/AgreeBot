import mongoose from 'mongoose';
import { PIPELINE } from './config';
import { syncGraviaWalletFilter } from './graviaClient';
import { fetchCs2Markets } from './gammaMarkets';
import { evaluateTrader } from './evaluateTrader';
import { mergeTraderLists, parseAddressList } from './mergeTraders';
import {
    CandidateTrader,
    CuratedTraderList,
    CURATED_LIST_ID,
    PipelineStatus,
    PIPELINE_STATUS_ID,
} from './models';

const RUNTIME_SETTINGS_ID = 'overrides';

export type EvalCycleStats = {
    evaluated: number;
    passed: number;
    failed: number;
    curated: number;
    applied: boolean;
    applyMessage?: string;
    errors: number;
};

function needsRefresh(
    evaluation: { evaluatedAt?: Date; pass?: boolean } | undefined,
    now: number
): boolean {
    if (!evaluation?.evaluatedAt) return true;
    // Failures are cheap to retry and usually mean the gates or category match changed.
    if (evaluation.pass === false) return true;
    const evaluatedAt = new Date(evaluation.evaluatedAt).getTime();
    return now - evaluatedAt >= PIPELINE.EVAL_CACHE_MS;
}

/**
 * Pick wallets to evaluate this cycle: stale curated + hottest recent discovery hits.
 */
export async function selectEvaluationQueue(): Promise<string[]> {
    const now = Date.now();
    const curated = (await CuratedTraderList.findById(CURATED_LIST_ID)
        .lean()
        .exec()) as { addresses?: string[] } | null;
    const curatedAddresses = (curated?.addresses || []).map((a: string) => a.toLowerCase());

    const recent = (await CandidateTrader.find({})
        .sort({ lastSeenAt: -1 })
        .limit(PIPELINE.MAX_EVAL_PER_CYCLE * 2)
        .lean()
        .exec()) as unknown as Array<{
        address: string;
        lastEvaluation?: { evaluatedAt?: Date; pass?: boolean };
    }>;

    const queue: string[] = [];
    const seen = new Set<string>();

    const maybeAdd = (
        address: string,
        evaluation?: { evaluatedAt?: Date; pass?: boolean },
        force = false
    ) => {
        const a = address.toLowerCase();
        if (seen.has(a)) return;
        if (!force && !needsRefresh(evaluation, now)) return;
        seen.add(a);
        queue.push(a);
    };

    for (const addr of curatedAddresses) {
        const doc = recent.find((r) => r.address === addr);
        maybeAdd(addr, doc?.lastEvaluation);
    }

    for (const doc of recent) {
        if (queue.length >= PIPELINE.MAX_EVAL_PER_CYCLE) break;
        maybeAdd(doc.address, doc.lastEvaluation);
    }

    // Keep curated wallets on the radar even when discovery is quiet
    if (queue.length < Math.min(10, curatedAddresses.length)) {
        for (const addr of curatedAddresses) {
            if (queue.length >= PIPELINE.MAX_EVAL_PER_CYCLE) break;
            maybeAdd(addr, undefined, true);
        }
    }

    return queue.slice(0, PIPELINE.MAX_EVAL_PER_CYCLE);
}

export async function runEvaluationCycle(): Promise<EvalCycleStats> {
    const stats: EvalCycleStats = {
        evaluated: 0,
        passed: 0,
        failed: 0,
        curated: 0,
        applied: false,
        errors: 0,
    };

    const queue = await selectEvaluationQueue();
    console.log(`[pipeline] evaluating ${queue.length} wallets`);

    let cs2ConditionIds: Set<string> | undefined;
    if (PIPELINE.PROFILE === 'cs2' && queue.length > 0) {
        try {
            const markets = await fetchCs2Markets();
            cs2ConditionIds = new Set(markets.map((m) => m.conditionId.toLowerCase()));
        } catch (error) {
            console.warn(
                '[pipeline] CS2 market list unavailable for eval:',
                error instanceof Error ? error.message : error
            );
        }
    }

    const reasonCounts = new Map<string, number>();

    for (const address of queue) {
        try {
            const snapshot = await evaluateTrader(address, { cs2ConditionIds });
            stats.evaluated += 1;
            if (snapshot.pass) stats.passed += 1;
            else {
                stats.failed += 1;
                for (const reason of snapshot.reasons) {
                    reasonCounts.set(reason, (reasonCounts.get(reason) || 0) + 1);
                }
            }

            await CandidateTrader.findOneAndUpdate(
                { address },
                {
                    $set: {
                        address,
                        lastEvaluation: snapshot,
                        updatedAt: new Date(),
                    },
                    $setOnInsert: {
                        firstSeenAt: new Date(),
                        lastSeenAt: new Date(),
                        discoveryTradeCount: 0,
                    },
                },
                { upsert: true }
            );
        } catch (error) {
            stats.errors += 1;
            const status = (error as { status?: number }).status;
            console.warn(
                `[pipeline] eval failed ${address.slice(0, 10)}…:`,
                error instanceof Error ? error.message : error
            );
            // Hard stop cycle on auth failure
            if (status === 401) throw error;
        }
    }

    const ranked = (await CandidateTrader.find({ 'lastEvaluation.pass': true })
        .sort({ 'lastEvaluation.score': -1 })
        .limit(PIPELINE.LIST_SIZE)
        .lean()
        .exec()) as unknown as Array<{
        address: string;
        lastEvaluation?: {
            pnl30d?: number;
            roi?: number;
            winRate?: number | null;
            volume30d?: number;
            tradesPerDay?: number;
            activeDays?: number;
            score?: number;
        };
    }>;

    const traders = ranked.map((doc, i) => ({
        address: doc.address,
        rank: i + 1,
        pnl30d: doc.lastEvaluation?.pnl30d ?? 0,
        roi: doc.lastEvaluation?.roi ?? 0,
        winRate: doc.lastEvaluation?.winRate ?? null,
        volume30d: doc.lastEvaluation?.volume30d ?? 0,
        tradesPerDay: doc.lastEvaluation?.tradesPerDay ?? 0,
        activeDays: doc.lastEvaluation?.activeDays ?? 0,
        score: doc.lastEvaluation?.score ?? 0,
    }));

    const addresses = traders.map((t) => t.address);
    stats.curated = addresses.length;

    await CuratedTraderList.findByIdAndUpdate(
        CURATED_LIST_ID,
        {
            $set: {
                addresses,
                traders,
                updatedAt: new Date(),
            },
        },
        { upsert: true }
    );

    // Drop stale failing candidates from "active curated" by rewriting list only.
    // Optionally prune ancient discovery noise.
    const pruneBefore = new Date(Date.now() - 14 * 86_400_000);
    await CandidateTrader.deleteMany({
        lastSeenAt: { $lt: pruneBefore },
        'lastEvaluation.pass': { $ne: true },
    });

    if (PIPELINE.AUTO_APPLY && addresses.length > 0) {
        const apply = await applyCuratedToBot(addresses);
        stats.applied = apply.ok;
        stats.applyMessage = apply.message;
    }

    await PipelineStatus.findByIdAndUpdate(
        PIPELINE_STATUS_ID,
        {
            $set: {
                updatedAt: new Date(),
                curatedCount: addresses.length,
                lastEvalAt: new Date(),
                lastEvalStats: {
                    evaluated: stats.evaluated,
                    passed: stats.passed,
                    failed: stats.failed,
                    curated: stats.curated,
                    errors: stats.errors,
                    applied: stats.applied ? 1 : 0,
                },
            },
        },
        { upsert: true }
    );

    console.log(
        `[pipeline] curated top ${addresses.length} | eval ${stats.evaluated} pass ${stats.passed} fail ${stats.failed} err ${stats.errors}` +
            (reasonCounts.size
                ? ` | ${[...reasonCounts.entries()]
                      .map(([reason, count]) => `${reason}×${count}`)
                      .join(', ')}`
                : '')
    );
    return stats;
}

async function readCurrentUserAddresses(): Promise<string[]> {
    const db = mongoose.connection.db;
    if (!db) return [];
    const doc = (await db.collection('runtime_settings').findOne(
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        { _id: RUNTIME_SETTINGS_ID } as any
    )) as { values?: { USER_ADDRESSES?: string } } | null;
    return parseAddressList(doc?.values?.USER_ADDRESSES);
}

/**
 * Merge pipeline curated wallets into the dashboard list.
 * Manual traders are never removed; only previously pipeline-applied wallets can rotate out.
 */
async function applyCuratedToBot(pipelineAddresses: string[]): Promise<{ ok: boolean; message: string }> {
    const db = mongoose.connection.db;
    if (!db) return { ok: false, message: 'Mongo not connected' };

    const curated = (await CuratedTraderList.findById(CURATED_LIST_ID)
        .lean()
        .exec()) as { appliedAddresses?: string[] } | null;

    const current = await readCurrentUserAddresses();
    const previousPipeline = curated?.appliedAddresses || [];
    const { merged, added, removedPipeline, keptManual } = mergeTraderLists({
        current,
        previousPipeline,
        nextPipeline: pipelineAddresses,
    });

    const csv = merged.join(',');
    await db.collection('runtime_settings').updateOne(
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        { _id: RUNTIME_SETTINGS_ID } as any,
        {
            $set: {
                'values.USER_ADDRESSES': csv,
                updatedAt: new Date(),
            },
        },
        { upsert: true }
    );

    const gravia = await syncGraviaWalletFilter(merged);
    let reloadMsg = 'reload skipped';
    if (PIPELINE.BOT_RELOAD_URL) {
        try {
            const res = await fetch(PIPELINE.BOT_RELOAD_URL, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                signal: AbortSignal.timeout(15_000),
            });
            reloadMsg = res.ok ? 'bot reloaded' : `bot reload HTTP ${res.status}`;
        } catch (error) {
            reloadMsg =
                error instanceof Error
                    ? `bot reload failed: ${error.message}`
                    : 'bot reload failed';
        }
    }

    const message =
        `merged traders=${merged.length} (manual=${keptManual.length}, pipeline=${pipelineAddresses.length}, ` +
        `+${added.length}, -${removedPipeline.length} pipeline-only) | ${gravia.message} | ${reloadMsg}`;

    await CuratedTraderList.findByIdAndUpdate(CURATED_LIST_ID, {
        $set: {
            appliedAddresses: parseAddressList(pipelineAddresses),
            lastApplyAt: new Date(),
            lastApplyMessage: message,
        },
    });
    console.log(`[pipeline] ${message}`);
    return { ok: gravia.ok || !PIPELINE.GRAVIA_FEED_ENABLED, message };
}
