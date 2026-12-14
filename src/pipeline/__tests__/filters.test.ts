import {
    computeRoi,
    detectBothSidesBetting,
    evaluateCs2Activity,
    evaluateGates,
    isCrypto5mTrade,
    isCs2Trade,
    isEsportsTrade,
    measureActivityCadence,
    meetsMinPosition,
} from '../filters';
import type { UserActivity } from '../graviaClient';

describe('pipeline filters', () => {
    it('detects crypto 5m slugs', () => {
        expect(
            isCrypto5mTrade({
                type: 'trade',
                slug: 'btc-updown-5m-1783674600',
            })
        ).toBe(true);
        expect(
            isCrypto5mTrade({
                type: 'trade',
                slug: 'will-bitcoin-hit-100k',
            })
        ).toBe(false);
    });

    it('detects CS2 / Counter-Strike slugs', () => {
        expect(
            isCs2Trade({
                type: 'trade',
                slug: 'cs2-boss-fxt-2026-03-23',
            })
        ).toBe(true);
        expect(
            isCs2Trade({
                type: 'trade',
                slug: 'will-faze-win-a-tier-1-event-in-2026',
                market: { question: 'Will FaZe win a Tier 1 Counter-Strike event in 2026?' },
            })
        ).toBe(true);
        expect(
            isCs2Trade({
                type: 'trade',
                slug: 'will-faze-win-a-tier-1-event-in-2026',
                event_slug: 'counter-strike-2026',
            })
        ).toBe(true);
        expect(
            isCs2Trade({
                type: 'trade',
                slug: 'btc-updown-5m-1',
            })
        ).toBe(false);
        expect(isEsportsTrade({ type: 'trade', slug: 'lol-t1-geng-2026-03-23' })).toBe(true);
        expect(isEsportsTrade({ type: 'trade', slug: 'dota2-liquid-spirit-2026-03-23' })).toBe(
            true
        );
        expect(isEsportsTrade({ type: 'trade', slug: 'val-sen-nrg-2026-03-23' })).toBe(true);
        expect(isEsportsTrade({ type: 'trade', slug: 'will-faze-win-a-tier-1-event-in-2026' })).toBe(
            false
        );
        expect(isEsportsTrade({ type: 'trade', slug: 'value-of-bitcoin' })).toBe(false);
    });

    it('enforces min position size', () => {
        expect(meetsMinPosition({ amount_usd: 29.99 }, 30)).toBe(false);
        expect(meetsMinPosition({ amount_usd: 30 }, 30)).toBe(true);
        expect(meetsMinPosition({ size: 100, price: 0.4 }, 30)).toBe(true);
        expect(meetsMinPosition({ value_usdc: 40, quantity: 100, price: 0.4 }, 30)).toBe(true);
        expect(meetsMinPosition({ value_usdc: 10 }, 30)).toBe(false);
    });

    it('counts a Gravia CS2 fill that reports value_usdc', () => {
        const now = new Date('2026-12-14T12:00:00Z');
        const cadence = measureActivityCadence(
            [
                {
                    type: 'trade',
                    timestamp: '2026-12-13T18:00:00Z',
                    side: 'buy',
                    value_usdc: 45,
                    quantity: 90,
                    price: 0.5,
                    market: {
                        slug: 'cs2-boss-fxt-2026-03-23',
                        condition_id: '0xabc',
                        question: 'Counter-Strike: BOSS vs Foxtrot',
                    },
                    outcome: { token_id: '111', name: 'BOSS' },
                },
                {
                    type: 'trade',
                    timestamp: '2026-12-13T18:05:00Z',
                    side: 'buy',
                    value_usdc: 12,
                    market: { slug: 'cs2-boss-fxt-2026-03-23', condition_id: '0xabc' },
                    outcome: { token_id: '222', name: 'Foxtrot' },
                },
            ],
            14,
            now,
            { profile: 'cs2', minPositionUsd: 30 }
        );
        expect(cadence.tradeCount).toBe(1);
    });

    it('flags both-sides betting on one condition', () => {
        const activities: UserActivity[] = [
            {
                type: 'trade',
                side: 'BUY',
                outcome: 'Up',
                condition_id: '0xabc',
                slug: 'btc-updown-5m-1',
                amount_usd: 50,
            },
            {
                type: 'trade',
                side: 'BUY',
                outcome: 'Down',
                condition_id: '0xabc',
                slug: 'btc-updown-5m-1',
                amount_usd: 50,
            },
        ];
        const result = detectBothSidesBetting(activities);
        expect(result.betsBothSides).toBe(true);
        expect(result.dualSidedMarkets).toBe(1);
    });

    it('allows one-sided markets', () => {
        const activities: UserActivity[] = [
            {
                type: 'trade',
                side: 'BUY',
                outcome: 'Up',
                condition_id: '0xabc',
                slug: 'eth-updown-5m-1',
                amount_usd: 50,
            },
            {
                type: 'trade',
                side: 'BUY',
                outcome: 'Up',
                condition_id: '0xdef',
                slug: 'eth-updown-5m-2',
                amount_usd: 50,
            },
        ];
        expect(detectBothSidesBetting(activities).betsBothSides).toBe(false);
    });

    it('measures CS2 cadence with min position', () => {
        const now = new Date('2026-11-24T12:00:00Z');
        const activities: UserActivity[] = [];
        for (let d = 0; d < 5; d++) {
            for (let t = 0; t < 3; t++) {
                activities.push({
                    type: 'trade',
                    slug: 'cs2-boss-fxt-2026-03-23',
                    amount_usd: t === 0 ? 10 : 40,
                    timestamp: new Date(now.getTime() - d * 86_400_000 - t * 60_000).toISOString(),
                });
            }
        }
        const cadence = measureActivityCadence(activities, 7, now, {
            profile: 'cs2',
            minPositionUsd: 30,
        });
        // 5 days × 2 qualifying trades (skip $10)
        expect(cadence.tradeCount).toBe(10);
        expect(cadence.activeDays).toBe(5);
    });

    it('computes roi and gates including min position', () => {
        expect(computeRoi(50, 400, 500)).toBeCloseTo(0.125);
        const pass = evaluateGates({
            pnlTotal: 50,
            roi: 0.125,
            winRate: 0.6,
            volumeTotal: 500,
            cadence: { tradeCount: 80, activeDays: 5, tradesPerDay: 11, lookbackDays: 7 },
            betsBothSides: false,
            minRoi: 0.1,
            minWinRate: 0.55,
            minVolumeUsd: 100,
            minTradesPerDay: 10,
            minActiveDaysPerWeek: 4,
            minPositionUsd: 30,
        });
        expect(pass.pass).toBe(true);

        const failPos = evaluateGates({
            pnlTotal: 50,
            roi: 0.2,
            winRate: 0.7,
            volumeTotal: 500,
            cadence: { tradeCount: 0, activeDays: 0, tradesPerDay: 0, lookbackDays: 7 },
            betsBothSides: false,
            minRoi: 0.1,
            minWinRate: 0.55,
            minVolumeUsd: 100,
            minTradesPerDay: 0,
            minActiveDaysPerWeek: 0,
            minPositionUsd: 30,
        });
        expect(failPos.pass).toBe(false);
        expect(failPos.reasons).toEqual(expect.arrayContaining(['no_trades_above_30_usd']));
    });

    it('qualifies CS2 activity on one $30 trade and rejects both-sides', () => {
        expect(
            evaluateCs2Activity({ tradeCount: 1, betsBothSides: false, minPositionUsd: 30 }).pass
        ).toBe(true);
        const both = evaluateCs2Activity({
            tradeCount: 4,
            betsBothSides: true,
            minPositionUsd: 30,
        });
        expect(both.pass).toBe(false);
        expect(both.reasons).toContain('bets_both_sides');
        expect(
            evaluateCs2Activity({ tradeCount: 0, betsBothSides: false, minPositionUsd: 30 }).reasons
        ).toContain('no_esports_trades_above_30_usd');
    });
});
