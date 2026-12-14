import mongoose from 'mongoose';
import { PIPELINE } from './config';
import { syncGraviaWalletFilter } from './graviaClient';
import { fetchEsportsMarkets } from './gammaMarkets';
import { evaluateTrader } from './evaluateTrader';
import { isEvaluationDue, nextFailureState } from './evalBackoff';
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

type QueueCandidate = {
    address: string;
    lastEvaluation?: { evaluatedAt?: Date; pass?: boolean };
    nextEvalAt?: Date;
    failStreak?: number;
    failSignature?: string;
};

function isDue(doc: QueueCandidate | undefined, now: number): boolean {
    if (!doc) return true;
    return isEvaluationDue({
        evaluatedAt: doc.lastEvaluation?.evaluatedAt,
        pass: doc.lastEvaluation?.pass,
        nextEvalAt: doc.nextEvalAt,
        failSignature: doc.failSignature,
        now,
        passCacheMs: PIPELINE.EVAL_CACHE_MS,
    });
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

    const nowDate = new Date(now);
    const dueFilter = {
        $or: [
            { nextEvalAt: null },
            { nextEvalAt: { $lte: nowDate } },
            { failSignature: { $regex: 'no_cs2_trades_above_' } },
        ],
    };
    const recent = (await CandidateTrader.find(dueFilter)
        .sort({ lastSeenAt: -1 })
        .limit(PIPELINE.MAX_EVAL_PER_CYCLE * 2)
        .select('address lastEvaluation nextEvalAt failStreak failSignature')
        .lean()
        .exec()) as unknown as QueueCandidate[];

    const curatedDocs = (
        curatedAddresses.length
            ? await CandidateTrader.find({ address: { $in: curatedAddresses } })
                  .select('address lastEvaluation nextEvalAt failStreak failSignature')
                  .lean()
                  .exec()
            : []
    ) as unknown as QueueCandidate[];

    const byAddress = new Map<string, QueueCandidate>();
    for (const doc of [...curatedDocs, ...recent]) {
        byAddress.set(doc.address.toLowerCase(), doc);
    }

    const queue: string[] = [];
    const seen = new Set<string>();

    const maybeAdd = (address: string) => {
        const a = address.toLowerCase();
        if (seen.has(a) || queue.length >= PIPELINE.MAX_EVAL_PER_CYCLE) return;
        if (!isDue(byAddress.get(a), now)) return;
        seen.add(a);
        queue.push(a);
    };

    for (const addr of curatedAddresses) maybeAdd(addr);
    for (const doc of recent) maybeAdd(doc.address);

    return queue;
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
    const backedOff = await CandidateTrader.countDocuments({
        nextEvalAt: { $gt: new Date() },
        'lastEvaluation.pass': false,
    }).exec();
    console.log(
        `[pipeline] evaluating ${queue.length} wallets` +
            (backedOff > 0 ? ` (${backedOff} backed off)` : '')
    );

    const priorDocs = (
        queue.length
            ? await CandidateTrader.find({ address: { $in: queue } })
                  .select('address failStreak failSignature')
                  .lean()
                  .exec()
            : []
    ) as unknown as Array<{ address: string; failStreak?: number; failSignature?: string }>;
    const priorByAddress = new Map(
        priorDocs.map((doc) => [doc.address.toLowerCase(), doc])
    );

    let esportsConditionIds: Set<string> | undefined;
    if (PIPELINE.PROFILE === 'cs2' && queue.length > 0) {
        try {
            const markets = await fetchEsportsMarkets();
            esportsConditionIds = new Set(markets.map((m) => m.conditionId.toLowerCase()));
        } catch (error) {
            console.warn(
                '[pipeline] esports market list unavailable for eval:',
                error instanceof Error ? error.message : error
            );
        }
    }

    const reasonCounts = new Map<string, number>();

    for (const address of queue) {
        try {
            const snapshot = await evaluateTrader(address, { esportsConditionIds });
            stats.evaluated += 1;
            if (snapshot.pass) stats.passed += 1;
            else {
                stats.failed += 1;
                for (const reason of snapshot.reasons) {
                    reasonCounts.set(reason, (reasonCounts.get(reason) || 0) + 1);
                }
            }

            const evaluatedAt = snapshot.evaluatedAt;
            const failure = snapshot.pass
                ? null
                : nextFailureState(priorByAddress.get(address), snapshot.reasons);
            const nextEvalAt = snapshot.pass
                ? new Date(evaluatedAt.getTime() + PIPELINE.EVAL_CACHE_MS)
                : new Date(evaluatedAt.getTime() + (failure?.backoffMs || 0));

            await CandidateTrader.findOneAndUpdate(
                { address },
                {
                    $set: {
                        address,
                        lastEvaluation: snapshot,
                        failStreak: snapshot.pass ? 0 : failure?.failStreak || 1,
                        failSignature: snapshot.pass ? '' : failure?.failSignature || '',
                        nextEvalAt,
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
