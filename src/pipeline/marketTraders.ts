import { PIPELINE } from './config';

const DATA_API_V2 = 'https://data-api.polymarket.com/v2';

type TradeRow = {
    proxy_wallet?: string;
    proxyWallet?: string;
    size?: number | string;
    price?: number | string;
    usdc_size?: number | string;
    usdcSize?: number | string;
};

function asNumber(raw: unknown): number | null {
    if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
    if (typeof raw === 'string' && raw.trim()) {
        const n = parseFloat(raw);
        if (Number.isFinite(n)) return n;
    }
    return null;
}

function tradeNotional(row: TradeRow): number {
    const usdc = asNumber(row.usdc_size ?? row.usdcSize);
    if (usdc != null && usdc > 0) return Math.abs(usdc);
    const size = asNumber(row.size);
    const price = asNumber(row.price);
    if (size != null && price != null && size > 0 && price > 0) return Math.abs(size * price);
    return 0;
}

/** Wallets with a fill at or above `minUsd`. Rows without a notional are skipped. */
export function walletsFromTrades(payload: unknown, minUsd: number): string[] {
    const rows = Array.isArray(payload)
        ? payload
        : payload && typeof payload === 'object' && Array.isArray((payload as { data?: unknown }).data)
          ? (payload as { data: TradeRow[] }).data
          : [];

    const wallets = new Set<string>();
    for (const row of rows as TradeRow[]) {
        const wallet = String(row.proxy_wallet || row.proxyWallet || '').toLowerCase();
        if (!/^0x[a-f0-9]{40}$/.test(wallet)) continue;
        const notional = tradeNotional(row);
        if (!(notional >= minUsd)) continue;
        wallets.add(wallet);
    }
    return [...wallets];
}

/**
 * Recent taker and maker fills on up to 20 condition IDs.
 * Does not use the Gravia rate budget.
 */
export async function fetchMarketTradeWallets(
    conditionIds: string[],
    minUsd = PIPELINE.MIN_POSITION_USD
): Promise<string[]> {
    const ids = [...new Set(conditionIds.map((id) => id.toLowerCase()).filter(Boolean))].slice(
        0,
        20
    );
    if (ids.length === 0) return [];

    const q = new URLSearchParams({
        condition: ids.join(','),
        limit: String(Math.min(Math.max(PIPELINE.CS2_SEED_TRADE_LIMIT, 1), 1000)),
        taker_only: 'false',
    });
    if (minUsd > 0) {
        q.set('filter_type', 'CASH');
        q.set('filter_amount', String(minUsd));
    }

    const res = await fetch(`${DATA_API_V2}/trades?${q}`, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) {
        const body = await res.text().catch(() => '');
        throw new Error(`Polymarket trades ${res.status}: ${body.slice(0, 180)}`);
    }
    return walletsFromTrades(await res.json(), minUsd);
}
