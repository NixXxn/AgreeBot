import {
    failureBackoffMs,
    failureSignature,
    isEvaluationDue,
    isStaleEsportsGate,
    nextFailureState,
} from '../evalBackoff';

describe('eval backoff', () => {
    const now = Date.parse('2026-12-14T12:00:00Z');

    it('backs off longer when the same gates keep failing', () => {
        const first = nextFailureState(undefined, ['no_cs2_trades_above_30_usd']);
        expect(first.failStreak).toBe(1);
        expect(first.backoffMs).toBe(15 * 60 * 1000);

        const second = nextFailureState(first, ['no_cs2_trades_above_30_usd']);
        expect(second.failStreak).toBe(2);
        expect(second.backoffMs).toBe(60 * 60 * 1000);

        const week = nextFailureState({ failStreak: 4, failSignature: first.failSignature }, [
            'no_cs2_trades_above_30_usd',
        ]);
        expect(week.failStreak).toBe(5);
        expect(week.backoffMs).toBe(failureBackoffMs(9));
    });

    it('resets the streak when the failure reason changes', () => {
        const next = nextFailureState(
            { failStreak: 4, failSignature: failureSignature(['bets_both_sides']) },
            ['no_cs2_trades_above_30_usd']
        );
        expect(next.failStreak).toBe(1);
    });

    it('skips a wallet until nextEvalAt', () => {
        expect(
            isEvaluationDue({
                evaluatedAt: new Date(now - 60_000),
                pass: false,
                nextEvalAt: new Date(now + 60_000),
                now,
                passCacheMs: 6 * 60 * 60 * 1000,
            })
        ).toBe(false);
        expect(
            isEvaluationDue({
                evaluatedAt: new Date(now - 60_000),
                pass: false,
                nextEvalAt: new Date(now - 1),
                now,
                passCacheMs: 6 * 60 * 60 * 1000,
            })
        ).toBe(true);
    });

    it('reopens wallets rejected only by the old CS2 gate', () => {
        expect(isStaleEsportsGate('no_cs2_trades_above_30_usd')).toBe(true);
        expect(isStaleEsportsGate('bets_both_sides')).toBe(false);
        expect(
            isEvaluationDue({
                evaluatedAt: new Date(now - 60_000),
                pass: false,
                nextEvalAt: new Date(now + 86_400_000),
                failSignature: 'no_cs2_trades_above_30_usd',
                now,
                passCacheMs: 6 * 60 * 60 * 1000,
            })
        ).toBe(true);
    });

    it('keeps a passing wallet cached until the cache window ends', () => {
        expect(
            isEvaluationDue({
                evaluatedAt: new Date(now - 60_000),
                pass: true,
                now,
                passCacheMs: 6 * 60 * 60 * 1000,
            })
        ).toBe(false);
    });
});
