import { NextResponse } from 'next/server';
import { getDb } from '@/lib/mongo';
import { normalizeTraderAddresses } from '@/lib/traders';
import {
  INACTIVE_WINDOW_MS,
  classifyActivityPage,
  traderActivityStatus,
  type TraderActivityStatus,
} from '@/lib/inactiveTraders';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

const DATA_API = 'https://data-api.polymarket.com/v2/activity';
const CONCURRENCY = 4;

async function mapPool<T, R>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<R>
): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  async function run() {
    for (;;) {
      const i = next;
      next += 1;
      if (i >= items.length) return;
      out[i] = await worker(items[i]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => run()));
  return out;
}

async function recentMongoTrade(address: string, cutoffSec: number): Promise<boolean> {
  const db = await getDb();
  if (!db) return false;
  const doc = await db
    .collection(`user_activities_${address}`)
    .find({ timestamp: { $gte: cutoffSec }, type: { $regex: /^trade$/i } })
    .limit(1)
    .next();
  return Boolean(doc);
}

/** One page of TRADE activity since `startSec`. Empty page = none in the window. */
async function activityPageCount(address: string, startSec: number): Promise<number | null> {
  const params = new URLSearchParams({
    user: address,
    limit: '1',
    type: 'TRADE',
    sort_direction: 'DESC',
    start: String(startSec),
  });
  try {
    const res = await fetch(`${DATA_API}?${params}`, {
      cache: 'no-store',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as { data?: unknown };
    return Array.isArray(body.data) ? body.data.length : 0;
  } catch {
    return null;
  }
}

async function statusFor(address: string, cutoffSec: number): Promise<TraderActivityStatus> {
  try {
    if (await recentMongoTrade(address, cutoffSec)) return 'active';
  } catch {
    /* fall through to Polymarket */
  }
  return classifyActivityPage(await activityPageCount(address, cutoffSec));
}

export async function POST(request: Request) {
  let body: { addresses?: unknown } = {};
  try {
    body = (await request.json()) as { addresses?: unknown };
  } catch {
    return NextResponse.json({ error: 'Expected JSON body' }, { status: 400 });
  }

  const addresses = normalizeTraderAddresses(
    Array.isArray(body.addresses) ? body.addresses.map((a) => String(a)) : []
  );
  if (addresses.length === 0) {
    return NextResponse.json({ inactive: [], active: [], unknown: [], windowDays: 7 });
  }

  const cutoffSec = Math.floor((Date.now() - INACTIVE_WINDOW_MS) / 1000);
  const statuses = await mapPool(addresses, CONCURRENCY, (address) =>
    statusFor(address, cutoffSec)
  );

  const inactive: string[] = [];
  const active: string[] = [];
  const unknown: string[] = [];
  addresses.forEach((address, i) => {
    const status = statuses[i] ?? traderActivityStatus(null);
    if (status === 'inactive') inactive.push(address);
    else if (status === 'active') active.push(address);
    else unknown.push(address);
  });

  return NextResponse.json({ inactive, active, unknown, windowDays: 7 });
}
