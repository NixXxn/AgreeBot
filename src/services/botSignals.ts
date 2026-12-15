import * as fs from 'fs';
import * as path from 'path';
import { ENV } from '../config/env';
import { BotSignal, BotSignalInterface } from '../models/botSignal';
import Logger from '../utils/logger';
import {
    retainTrackedSignalsByLedger,
    UNENTERED_TRADE_LIMIT,
} from '../utils/signalRetention';

export type RecordBotSignalInput = Omit<BotSignalInterface, 'createdAt' | 'paper'> & {
    paper?: boolean;
    createdAt?: number;
};

const LEDGER_DIR = path.join(process.cwd(), 'trader_reports');
const LEDGER_PATH = path.join(LEDGER_DIR, 'paper_ledger.jsonl');

/**
 * Append-only file backup so paper history survives Mongo wipes / redeploys
 * when the trader_reports directory is preserved (or until the next image rebuild).
 */
const appendLedgerFile = (doc: BotSignalInterface & { _id?: unknown }): void => {
    try {
        if (!fs.existsSync(LEDGER_DIR)) {
            fs.mkdirSync(LEDGER_DIR, { recursive: true });
        }
        const line = JSON.stringify({
            _id: doc._id ? String(doc._id) : undefined,
            conditionId: doc.conditionId,
            asset: doc.asset,
            side: doc.side,
            title: doc.title,
            slug: doc.slug,
            eventSlug: doc.eventSlug,
            outcome: doc.outcome,
            entryPrice: doc.entryPrice,
            sizeUsd: doc.sizeUsd,
            agreementCount: doc.agreementCount,
            agreeingTraders: doc.agreeingTraders,
            entered: doc.entered,
            paper: doc.paper,
            reason: doc.reason,
            minAgreement: doc.minAgreement,
            createdAt: doc.createdAt,
        });
        fs.appendFileSync(LEDGER_PATH, line + '\n', 'utf-8');
        trimLedgerFile();
    } catch (error) {
        Logger.warning(
            `Failed to append paper ledger file: ${error instanceof Error ? error.message : String(error)}`
        );
    }
};

/** Keep the file backup aligned with the list: all entered rows, latest unentered only. */
const trimLedgerFile = (): void => {
    try {
        if (!fs.existsSync(LEDGER_PATH)) return;
        const rows = fs
            .readFileSync(LEDGER_PATH, 'utf-8')
            .split('\n')
            .filter(Boolean)
            .map((line) => {
                try {
                    return JSON.parse(line) as BotSignalInterface;
                } catch {
                    return null;
                }
            })
            .filter((row): row is BotSignalInterface => row != null);
        const kept = retainTrackedSignalsByLedger(rows);
        if (kept.length === rows.length) return;
        const body = kept.map((row) => JSON.stringify(row)).join('\n');
        fs.writeFileSync(LEDGER_PATH, body ? `${body}\n` : '', 'utf-8');
    } catch (error) {
        Logger.warning(
            `Failed to trim paper ledger file: ${error instanceof Error ? error.message : String(error)}`
        );
    }
};

/** Drop skipped Mongo rows past the list cap for this paper/live ledger. */
const pruneUnenteredSignals = async (paper: boolean): Promise<void> => {
    const extra = await BotSignal.find({ entered: { $ne: true }, paper })
        .sort({ createdAt: -1 })
        .skip(UNENTERED_TRADE_LIMIT)
        .select('_id')
        .lean()
        .exec();
    if (extra.length === 0) return;
    await BotSignal.deleteMany({ _id: { $in: extra.map((doc) => doc._id) } });
};

/**
 * Persist a bot decision (entered or skipped) for the dashboard Trades / My Trades sections.
 * Entered rows are kept. Unentered rows are capped at the latest 200 per ledger.
 */
export const recordBotSignal = async (input: RecordBotSignalInput): Promise<void> => {
    const payload = {
        ...input,
        paper: input.paper ?? ENV.PAPER_MODE,
        createdAt: input.createdAt ?? Math.floor(Date.now() / 1000),
    };

    try {
        const created = await BotSignal.create(payload);
        appendLedgerFile({
            ...payload,
            _id: created._id,
        });
        try {
            await pruneUnenteredSignals(Boolean(payload.paper));
        } catch (pruneError) {
            Logger.warning(
                `Failed to prune unentered signals: ${
                    pruneError instanceof Error ? pruneError.message : String(pruneError)
                }`
            );
        }
    } catch (error) {
        Logger.warning(
            `Failed to record bot signal in Mongo: ${error instanceof Error ? error.message : String(error)}`
        );
        // Still try file backup so history is not lost
        appendLedgerFile(payload);
    }
};
