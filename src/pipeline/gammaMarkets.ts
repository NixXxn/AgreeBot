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

/**
 * Pull live Counter-Strike 2 / esports market condition IDs from Polymarket Gamma
 * (sport tag `cs2` → primaryTagId 100780).
 */
export async function fetchCs2Markets(opts?: {
    tagId?: number;
    maxMarkets?: number;
}): Promise<GammaMarketRef[]> {
    const tagId = opts?.tagId ?? PIPELINE.CS2_GAMMA_TAG_ID;
    const maxMarkets = opts?.maxMarkets ?? PIPELINE.CS2_MAX_MARKETS;
    const out: GammaMarketRef[] = [];
    const seen = new Set<string>();

    const limit = 50;
    for (let offset = 0; offset < 500 && out.length < maxMarkets; offset += limit) {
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
                // Prefer explicit CS2 match markets; still accept other tag markets
                // (e.g. long-term CS team props under the same sport tag).
                seen.add(conditionId);
                out.push({ conditionId, slug, question });
                if (out.length >= maxMarkets) break;
            }
            if (out.length >= maxMarkets) break;
        }

        if (events.length < limit) break;
    }

    // Prefer `cs2-*` match slugs first so the WS filter budget covers live matches.
    out.sort((a, b) => {
        const aCs = /^cs2[-_]/i.test(a.slug) ? 0 : 1;
        const bCs = /^cs2[-_]/i.test(b.slug) ? 0 : 1;
        return aCs - bCs;
    });

    return out.slice(0, maxMarkets);
}
