import { PIPELINE } from './config';

export type GammaMarketRef = {
    conditionId: string;
    slug: string;
    question?: string;
};

type GammaMarket = {
    conditionId?: string;
    condition_id?: string;
    slug?: string;
    question?: string;
    active?: boolean;
    closed?: boolean;
};

type GammaEvent = {
    title?: string;
    markets?: GammaMarket[];
};

/** Game token from a slug so CS2 does not crowd out LoL, Dota, and Valorant. */
export function gameKey(slug: string): string {
    const token = (slug.split(/[-_]/)[0] || 'other').toLowerCase();
    return token || 'other';
}

/** Round-robin markets by game so a rotating window covers every title. */
export function interleaveByGame(markets: GammaMarketRef[]): GammaMarketRef[] {
    const groups = new Map<string, GammaMarketRef[]>();
    for (const market of markets) {
        const key = gameKey(market.slug);
        const group = groups.get(key);
        if (group) group.push(market);
        else groups.set(key, [market]);
    }
    const keys = [...groups.keys()];
    const out: GammaMarketRef[] = [];
    let round = 0;
    while (out.length < markets.length) {
        let added = false;
        for (const key of keys) {
            const group = groups.get(key);
            const market = group?.[round];
            if (!market) continue;
            out.push(market);
            added = true;
        }
        if (!added) break;
        round += 1;
    }
    return out;
}

export function rotateSlice<T>(items: T[], cursor: number, size: number): { items: T[]; nextCursor: number } {
    if (items.length === 0 || size <= 0) return { items: [], nextCursor: 0 };
    const take = Math.min(size, items.length);
    const start = ((cursor % items.length) + items.length) % items.length;
    const sliced: T[] = [];
    for (let i = 0; i < take; i++) sliced.push(items[(start + i) % items.length]);
    return { items: sliced, nextCursor: (start + take) % items.length };
}

/**
 * Pull live esports market condition IDs from Polymarket Gamma (tag `esports` = 64).
 */
export async function fetchEsportsMarkets(opts?: {
    tagId?: number;
    maxMarkets?: number;
}): Promise<GammaMarketRef[]> {
    const tagId = opts?.tagId ?? PIPELINE.ESPORTS_GAMMA_TAG_ID;
    const maxMarkets = opts?.maxMarkets ?? PIPELINE.ESPORTS_MAX_MARKETS;
    const out: GammaMarketRef[] = [];
    const seen = new Set<string>();

    const limit = 100;
    for (let offset = 0; offset < 5000 && out.length < maxMarkets; offset += limit) {
        const q = new URLSearchParams({
            tag_id: String(tagId),
            active: 'true',
            closed: 'false',
            limit: String(limit),
            offset: String(offset),
        });
        const res = await fetch(`${PIPELINE.GAMMA_API_BASE}/events?${q}`, {
            headers: { Accept: 'application/json' },
            signal: AbortSignal.timeout(20_000),
        });
        if (!res.ok) {
            const body = await res.text().catch(() => '');
            throw new Error(`Gamma events ${res.status}: ${body.slice(0, 200)}`);
        }
        const events = (await res.json()) as GammaEvent[];
        if (!Array.isArray(events) || events.length === 0) break;

        for (const event of events) {
            for (const market of event.markets || []) {
                if (market.closed === true) continue;
                if (market.active === false) continue;
                const conditionId = (
                    market.conditionId ||
                    market.condition_id ||
                    ''
                ).toLowerCase();
                if (!conditionId || seen.has(conditionId)) continue;

                const slug = market.slug || '';
                const question = market.question || event.title || '';
                seen.add(conditionId);
                out.push({ conditionId, slug, question });
                if (out.length >= maxMarkets) break;
            }
            if (out.length >= maxMarkets) break;
        }

        if (events.length < limit) break;
    }

    return interleaveByGame(out).slice(0, maxMarkets);
}

/** @deprecated Use fetchEsportsMarkets. Kept for callers that still say CS2. */
export async function fetchCs2Markets(opts?: {
    tagId?: number;
    maxMarkets?: number;
}): Promise<GammaMarketRef[]> {
    return fetchEsportsMarkets(opts);
}
