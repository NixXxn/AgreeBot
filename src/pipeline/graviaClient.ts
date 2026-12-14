import { PIPELINE } from './config';
import { GraviaRateLimiter } from './rateLimiter';

export const rateLimiter = new GraviaRateLimiter(
    PIPELINE.RATE_LIMIT_PER_MIN,
    PIPELINE.RATE_LIMIT_MIN_REMAINING
);

export type CurrentMarket = {
    condition_id: string;
    slug: string;
    crypto: string;
    interval: string;
    token_ids: string[];
    start_time?: number;
    end_time?: number;
};

type CategoryMetric = {
    slug: string;
    label: string;
    unique_markets: number;
    win_rate: number | null;
    pnl: { total: number; positive: number; negative: number };
    volume: {
        total: number;
        buy: number;
        sell: number;
        redemption: number;
        split: number;
        merge: number;
    };
    positions: { total: number; open: number; closed: number };
    children: CategoryMetric[];
};

export type UserCategoryMetrics = {
    user_address: string;
    window: string;
    as_of: string;
    categories: CategoryMetric[];
};

export type ActivityOutcome = {
    token_id?: string;
    name?: string;
};

export type UserActivity = {
    type?: string;
    timestamp?: string | number;
    side?: string;
    /** REST feeds nest this; older rows used a plain outcome name. */
    outcome?: string | ActivityOutcome;
    token_id?: string;
    condition_id?: string;
    slug?: string;
    title?: string;
    event_slug?: string;
    market?: {
        condition_id?: string;
        slug?: string;
        event_slug?: string;
        outcomes?: string[];
        question?: string;
    };
    amount_usd?: number | string;
    /** Gravia activities: USDC notional of the fill. */
    value_usdc?: number | string;
    usdc_size?: number | string;
    price?: number | string;
    size?: number | string;
    /** Gravia activities: share count. */
    quantity?: number | string;
};

async function graviaFetch<T>(
    path: string,
    init: RequestInit = {},
    attempt = 0
): Promise<T> {
    await rateLimiter.acquire();

    const res = await fetch(`${PIPELINE.GRAVIA_BASE}${path}`, {
        ...init,
        headers: {
            Authorization: PIPELINE.GRAVIA_API,
            Accept: 'application/json',
            ...(init.body ? { 'Content-Type': 'application/json' } : {}),
            ...(init.headers || {}),
        },
    });

    rateLimiter.observeHeaders(res.headers);

    if (res.status === 429 && attempt < 5) {
        rateLimiter.observeRetryAfter(res.headers);
        await res.arrayBuffer().catch(() => undefined);
        return graviaFetch<T>(path, init, attempt + 1);
    }

    if (res.status === 503 && attempt < 4) {
        await res.arrayBuffer().catch(() => undefined);
        await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
        return graviaFetch<T>(path, init, attempt + 1);
    }

    if (!res.ok) {
        const body = await res.text().catch(() => '');
        const err = new Error(`Gravia ${res.status} ${path}: ${body.slice(0, 240)}`);
        (err as Error & { status?: number }).status = res.status;
        throw err;
    }

    return (await res.json()) as T;
}

export async function getCurrentCryptoMarket(
    crypto: string,
    interval = PIPELINE.INTERVAL
): Promise<CurrentMarket | null> {
    const q = new URLSearchParams({ crypto, interval });
    const body = await graviaFetch<{
        current_market?: CurrentMarket;
        data?: { current_market?: CurrentMarket };
    }>(`/api/v1/markets/crypto/current?${q}`);

    const market = body.current_market ?? body.data?.current_market;
    if (!market?.condition_id) return null;
    return {
        condition_id: market.condition_id.toLowerCase(),
        slug: market.slug,
        crypto: market.crypto || crypto,
        interval: market.interval || interval,
        token_ids: (market.token_ids || []).map(String),
        start_time: market.start_time,
        end_time: market.end_time,
    };
}

export async function getUserCategoryMetrics(
    user: string,
    window: 'live' | '1d' | '7d' | '30d' | '60d' = '30d'
): Promise<UserCategoryMetrics> {
    const q = new URLSearchParams({ user, window });
    return graviaFetch<UserCategoryMetrics>(`/api/v1/users/categories?${q}`);
}

export async function getUserActivities(
    user: string,
    opts: {
        from?: string;
        to?: string;
        types?: string;
        limit?: number;
        cursor?: string;
        market_id?: string;
    } = {}
): Promise<{ activities: UserActivity[]; page?: { next_cursor?: string; has_more?: boolean } }> {
    const q = new URLSearchParams({ user });
    if (opts.from) q.set('from', opts.from);
    if (opts.to) q.set('to', opts.to);
    if (opts.types) q.set('types', opts.types);
    if (opts.limit) q.set('limit', String(opts.limit));
    if (opts.cursor) q.set('cursor', opts.cursor);
    if (opts.market_id) q.set('market_id', opts.market_id);

    const body = await graviaFetch<{
        activities?: UserActivity[];
        data?: UserActivity[] | { activities?: UserActivity[] };
        page?: { next_cursor?: string; has_more?: boolean };
    }>(`/api/v1/users/activities?${q}`);

    const activities =
        body.activities ||
        (Array.isArray(body.data)
            ? body.data
            : body.data && typeof body.data === 'object' && 'activities' in body.data
              ? (body.data as { activities?: UserActivity[] }).activities
              : []) ||
        [];

    return { activities, page: body.page };
}

/** Paginate activities with a hard page cap to protect the rate budget. */
export async function collectUserActivities(
    user: string,
    opts: { from: string; types?: string; maxPages?: number }
): Promise<UserActivity[]> {
    const maxPages = opts.maxPages ?? 8;
    const out: UserActivity[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < maxPages; page++) {
        const res = await getUserActivities(user, {
            from: opts.from,
            types: opts.types || 'trade',
            limit: 100,
            cursor,
        });
        out.push(...res.activities);
        if (!res.page?.has_more || !res.page.next_cursor) break;
        cursor = res.page.next_cursor;
    }
    return out;
}

/** Filters that belong on `trader_new_trade`. A PUT replaces the whole filters object. */
const TRADER_WEBHOOK_FILTER_KEYS = [
    'condition_ids',
    'event_slugs',
    'trade_types',
    'min_usd_value',
    'min_price',
    'max_price',
    'exclude_shortterm_markets',
] as const;

export type GraviaWebhookConfig = {
    id?: string;
    event?: string;
    status?: string;
    filters?: Record<string, unknown>;
};

export type WebhookWalletSyncPlan =
    | { action: 'skip'; message: string }
    | { action: 'update'; filters: Record<string, unknown>; message: string };

/**
 * Wallet lists apply only to `trader_new_trade`. Replacing filters on `close_to_bond`
 * drops `min_price` / `max_price` and Gravia rejects the update.
 */
export function planWebhookWalletSync(
    subscription: GraviaWebhookConfig | null,
    walletAddresses: string[]
): WebhookWalletSyncPlan {
    if (!subscription?.event) {
        return { action: 'skip', message: 'Gravia subscription not found — skip wallet sync' };
    }
    if (subscription.event !== 'trader_new_trade') {
        const status = subscription.status ? `, status ${subscription.status}` : '';
        return {
            action: 'skip',
            message:
                `Gravia subscription is ${subscription.event}${status} — wallet filter applies only to trader_new_trade; left unchanged`,
        };
    }

    const filters: Record<string, unknown> = { wallet_addresses: walletAddresses };
    const existing = subscription.filters || {};
    for (const key of TRADER_WEBHOOK_FILTER_KEYS) {
        if (existing[key] != null) filters[key] = existing[key];
    }
    return {
        action: 'update',
        filters,
        message: `Gravia subscription synced (${walletAddresses.length} wallets)`,
    };
}

function unwrapWebhook(body: unknown): GraviaWebhookConfig | null {
    if (!body || typeof body !== 'object') return null;
    const record = body as { data?: GraviaWebhookConfig };
    const data = record.data && typeof record.data === 'object' ? record.data : (body as GraviaWebhookConfig);
    if (!data.event && !data.id) return null;
    return data;
}

export async function syncGraviaWalletFilter(wallets: string[]): Promise<{
    ok: boolean;
    message: string;
}> {
    if (!PIPELINE.GRAVIA_FEED_ENABLED) {
        return { ok: true, message: 'Gravia feed disabled — skip subscription sync' };
    }
    if (!PIPELINE.GRAVIA_SUBSCRIPTION_ID) {
        return { ok: false, message: 'GRAVIA_SUBSCRIPTION_ID missing — skip sync' };
    }

    const wallet_addresses = wallets
        .map((w) => w.toLowerCase())
        .filter((w) => /^0x[a-f0-9]{40}$/.test(w))
        .slice(0, 500);

    try {
        const current = unwrapWebhook(
            await graviaFetch<unknown>(`/v1/webhooks/${PIPELINE.GRAVIA_SUBSCRIPTION_ID}`)
        );
        const plan = planWebhookWalletSync(current, wallet_addresses);
        if (plan.action === 'skip') {
            return { ok: true, message: plan.message };
        }

        await graviaFetch(`/v1/webhooks/${PIPELINE.GRAVIA_SUBSCRIPTION_ID}`, {
            method: 'PUT',
            body: JSON.stringify({ filters: plan.filters }),
        });
        return { ok: true, message: plan.message };
    } catch (error) {
        return {
            ok: false,
            message: error instanceof Error ? error.message : String(error),
        };
    }
}

export function flattenCategories(categories: CategoryMetric[]): CategoryMetric[] {
    const out: CategoryMetric[] = [];
    const walk = (nodes: CategoryMetric[]) => {
        for (const n of nodes) {
            out.push(n);
            if (n.children?.length) walk(n.children);
        }
    };
    walk(categories);
    return out;
}

export function pickCryptoCategory(categories: CategoryMetric[]): CategoryMetric | null {
    const flat = flattenCategories(categories);
    const prefer =
        flat.find((c) => /5m|up.?down|short.?term/i.test(c.slug)) ||
        flat.find((c) => c.slug === 'crypto.prices') ||
        flat.find((c) => c.slug === 'crypto' || c.slug.startsWith('crypto.'));
    return prefer || null;
}

/** Prefer an esports category, then a specific title, then any sports category (for ranking only). */
export function pickCs2Category(categories: CategoryMetric[]): CategoryMetric | null {
    const flat = flattenCategories(categories);
    const text = (c: CategoryMetric) => `${c.slug} ${c.label}`;
    return (
        flat.find((c) => /esport/i.test(text(c))) ||
        flat.find((c) =>
            /cs2|counter.?strike|csgo|dota|valorant|league of legends|\blol\b/i.test(text(c))
        ) ||
        flat.find((c) => /(^|\.)sports?($|\.)/i.test(c.slug) || /^sports?$/i.test(c.label)) ||
        null
    );
}

export function pickProfileCategory(
    categories: CategoryMetric[]
): CategoryMetric | null {
    return PIPELINE.PROFILE === 'cs2'
        ? pickCs2Category(categories)
        : pickCryptoCategory(categories);
}
