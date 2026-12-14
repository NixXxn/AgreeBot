import WebSocket from 'ws';
import { PIPELINE } from './config';
import { getCurrentCryptoMarket, type CurrentMarket } from './graviaClient';
import { fetchEsportsMarkets, rotateSlice, type GammaMarketRef } from './gammaMarkets';
import { fetchMarketTradeWallets } from './marketTraders';
import { CandidateTrader } from './models';

type TradeFrame = {
    type?: string;
    status?: string;
    user_address?: string;
    condition_id?: string;
    token_id?: string;
};

export type DiscoveryStats = {
    connected: boolean;
    marketsTracked: number;
    tradesSeen: number;
    candidatesTouched: number;
    profile: string;
    lastMarketRefreshAt?: Date;
    lastError?: string;
};

type TrackedMarket = {
    condition_id: string;
    slug: string;
    label: string;
};

/**
 * Live Gravia transaction stream filtered to current profile market condition IDs.
 * Discovery only — never blocks the copy-trading bot process.
 *
 * Uses the `ws` package (Node 20 Alpine has no global WebSocket).
 */
export class DiscoveryStream {
    private ws: WebSocket | null = null;
    private stopped = false;
    private reconnectAttempt = 0;
    private marketRefreshTimer: NodeJS.Timeout | null = null;
    private markets = new Map<string, TrackedMarket>();
    private pendingCandidateWrites = new Map<
        string,
        { lastSeenAt: Date; delta: number }
    >();
    private flushTimer: NodeJS.Timeout | null = null;
    private lastMarketLog = '';
    private seedCursor = 0;
    private watchCursor = 0;
    /** Full esports universe used for seeding. The WebSocket only watches a rotating window. */
    private esportsMarkets: GammaMarketRef[] = [];

    readonly stats: DiscoveryStats = {
        connected: false,
        marketsTracked: 0,
        tradesSeen: 0,
        candidatesTouched: 0,
        profile: PIPELINE.PROFILE,
    };

    async start(): Promise<void> {
        this.stopped = false;
        await this.refreshMarkets();
        this.connect();
        this.marketRefreshTimer = setInterval(() => {
            this.refreshMarkets().catch((err) => {
                this.stats.lastError =
                    err instanceof Error ? err.message : String(err);
            });
        }, PIPELINE.MARKET_REFRESH_MS);
        this.flushTimer = setInterval(() => {
            this.flushCandidates().catch(() => undefined);
        }, 5_000);
    }

    stop(): void {
        this.stopped = true;
        if (this.marketRefreshTimer) clearInterval(this.marketRefreshTimer);
        if (this.flushTimer) clearInterval(this.flushTimer);
        this.ws?.removeAllListeners();
        this.ws?.close();
        this.ws = null;
        this.stats.connected = false;
        void this.flushCandidates();
    }

    getConditionIds(): string[] {
        return [...this.markets.keys()];
    }

    private connect(): void {
        if (this.stopped) return;

        const url = new URL(
            `${PIPELINE.GRAVIA_BASE.replace('https://', 'wss://')}/api/v1/streams/transactions`
        );
        url.searchParams.set('streams', 'trades');
        url.searchParams.set('mempool', 'false');
        url.searchParams.set('api_key', PIPELINE.GRAVIA_API);

        const ws = new WebSocket(url.toString());
        this.ws = ws;

        ws.on('open', () => {
            this.stats.connected = true;
            this.reconnectAttempt = 0;
            this.applyMarketFilter();
            console.log('[pipeline] discovery WS connected');
        });

        ws.on('message', (data) => {
            try {
                const raw = typeof data === 'string' ? data : data.toString('utf8');
                this.onMessage(JSON.parse(raw));
            } catch {
                /* ignore malformed frames */
            }
        });

        ws.on('close', () => {
            this.stats.connected = false;
            this.ws = null;
            if (this.stopped) return;
            const delay = Math.min(60_000, 1000 * 2 ** this.reconnectAttempt);
            this.reconnectAttempt += 1;
            console.warn(`[pipeline] discovery WS closed — reconnect in ${delay}ms`);
            setTimeout(() => this.connect(), delay);
        });

        ws.on('error', () => {
            this.stats.lastError = 'websocket_error';
        });
    }

    private onMessage(msg: TradeFrame & { action?: string; type?: string }): void {
        if (msg.type === 'welcome' || msg.type === 'heartbeat' || msg.type === 'pong') return;
        if (msg.type === 'filter.updated' || msg.type === 'filter.rejected') return;
        if (msg.type !== 'trade') return;
        if (msg.status && msg.status !== 'confirmed') return;

        const wallet = (msg.user_address || '').toLowerCase();
        const conditionId = (msg.condition_id || '').toLowerCase();
        if (!/^0x[a-f0-9]{40}$/.test(wallet)) return;
        if (!conditionId || !this.markets.has(conditionId)) return;

        this.stats.tradesSeen += 1;
        const prev = this.pendingCandidateWrites.get(wallet);
        this.pendingCandidateWrites.set(wallet, {
            lastSeenAt: new Date(),
            delta: (prev?.delta || 0) + 1,
        });
    }

    private async refreshMarkets(): Promise<void> {
        const next =
            PIPELINE.PROFILE === 'cs2'
                ? await this.refreshEsportsMarkets()
                : await this.refreshCryptoMarkets();

        this.markets = next;
        this.stats.marketsTracked = next.size;
        this.stats.profile = PIPELINE.PROFILE;
        this.stats.lastMarketRefreshAt = new Date();
        this.applyMarketFilter();
        if (PIPELINE.PROFILE === 'cs2') {
            this.seedRecentTraders().catch((err) => {
                this.stats.lastError = err instanceof Error ? err.message : String(err);
            });
        }
        const line =
            PIPELINE.PROFILE === 'cs2'
                ? `[pipeline] tracking ${next.size}/${this.esportsMarkets.length} esports markets (Gamma tag ${PIPELINE.ESPORTS_GAMMA_TAG_ID})`
                : `[pipeline] tracking ${next.size} crypto markets: ${[...next.values()].map((m) => m.label).join(',')}`;
        if (line !== this.lastMarketLog) {
            this.lastMarketLog = line;
            console.log(line);
        }
    }

    private async refreshEsportsMarkets(): Promise<Map<string, TrackedMarket>> {
        const next = new Map<string, TrackedMarket>();
        try {
            const markets = await fetchEsportsMarkets();
            this.esportsMarkets = markets;
            const window = rotateSlice(markets, this.watchCursor, PIPELINE.CS2_MAX_MARKETS);
            this.watchCursor = window.nextCursor;
            for (const m of window.items) {
                next.set(m.conditionId, {
                    condition_id: m.conditionId,
                    slug: m.slug,
                    label: m.slug || m.question || m.conditionId.slice(0, 10),
                });
            }
        } catch (error) {
            this.stats.lastError =
                error instanceof Error ? error.message : String(error);
        }
        return next;
    }

    private async refreshCryptoMarkets(): Promise<Map<string, TrackedMarket>> {
        const next = new Map<string, TrackedMarket>();
        for (const crypto of PIPELINE.CRYPTOS) {
            try {
                const market: CurrentMarket | null = await getCurrentCryptoMarket(
                    crypto,
                    PIPELINE.INTERVAL
                );
                if (market?.condition_id) {
                    next.set(market.condition_id.toLowerCase(), {
                        condition_id: market.condition_id.toLowerCase(),
                        slug: market.slug,
                        label: market.crypto,
                    });
                }
            } catch (error) {
                this.stats.lastError =
                    error instanceof Error ? error.message : String(error);
            }
        }
        return next;
    }

    /** Rotate through every live esports market and remember wallets with a ≥ min-position fill. */
    private async seedRecentTraders(): Promise<void> {
        const ids = this.esportsMarkets.map((m) => m.conditionId);
        if (ids.length === 0) return;
        const batchSize = Math.min(Math.max(PIPELINE.CS2_SEED_BATCH, 1), 20);
        const batch: string[] = [];
        for (let i = 0; i < batchSize && i < ids.length; i++) {
            batch.push(ids[(this.seedCursor + i) % ids.length]);
        }
        this.seedCursor = (this.seedCursor + batch.length) % ids.length;

        const wallets = await fetchMarketTradeWallets(batch, PIPELINE.MIN_POSITION_USD);
        if (wallets.length === 0) return;

        const now = new Date();
        await CandidateTrader.bulkWrite(
            wallets.map((address) => ({
                updateOne: {
                    filter: { address },
                    update: {
                        $set: { lastSeenAt: now, updatedAt: now },
                        $setOnInsert: { firstSeenAt: now, address, discoveryTradeCount: 0 },
                    },
                    upsert: true,
                },
            })),
            { ordered: false }
        );
        this.stats.candidatesTouched += wallets.length;
        console.log(
            `[pipeline] seeded ${wallets.length} esports wallets from ${batch.length} markets (≥$${PIPELINE.MIN_POSITION_USD})`
        );
    }

    private applyMarketFilter(): void {
        if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
        const markets = [...this.markets.keys()];
        // Clear then set so rotated markets drop out of the filter.
        this.ws.send(JSON.stringify({ action: 'filter.clear', target: 'markets' }));
        if (markets.length > 0) {
            this.ws.send(JSON.stringify({ action: 'filter.add', markets }));
        }
    }

    private async flushCandidates(): Promise<void> {
        if (this.pendingCandidateWrites.size === 0) return;
        const batch = [...this.pendingCandidateWrites.entries()];
        this.pendingCandidateWrites.clear();

        const ops = batch.map(([address, info]) => ({
            updateOne: {
                filter: { address },
                update: {
                    $set: { lastSeenAt: info.lastSeenAt, updatedAt: new Date() },
                    $setOnInsert: { firstSeenAt: info.lastSeenAt, address },
                    $inc: { discoveryTradeCount: info.delta },
                },
                upsert: true,
            },
        }));

        await CandidateTrader.bulkWrite(ops, { ordered: false });
        this.stats.candidatesTouched += batch.length;
    }
}
