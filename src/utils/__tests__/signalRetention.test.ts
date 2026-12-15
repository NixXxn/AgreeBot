import {
    retainTrackedSignals,
    retainTrackedSignalsByLedger,
    UNENTERED_TRADE_LIMIT,
} from '../signalRetention';

describe('trade list retention', () => {
    it('keeps every entered trade and only the newest unentered ones', () => {
        const signals = [
            { id: 'old-skip', entered: false, createdAt: 1 },
            { id: 'new-skip', entered: false, createdAt: 3 },
            { id: 'mid-skip', entered: false, createdAt: 2 },
            { id: 'old-fill', entered: true, createdAt: 1 },
            { id: 'new-fill', entered: true, createdAt: 4 },
        ];
        const kept = retainTrackedSignals(signals, 2);
        expect(kept.map((s) => s.id)).toEqual(['new-fill', 'new-skip', 'mid-skip', 'old-fill']);
    });

    it('caps paper and live skipped lists separately', () => {
        const signals = [
            { id: 'p-skip-old', entered: false, paper: true, createdAt: 1 },
            { id: 'p-skip-new', entered: false, paper: true, createdAt: 2 },
            { id: 'l-skip-old', entered: false, paper: false, createdAt: 1 },
            { id: 'l-skip-new', entered: false, paper: false, createdAt: 2 },
            { id: 'p-fill', entered: true, paper: true, createdAt: 1 },
        ];
        const kept = retainTrackedSignalsByLedger(signals, 1);
        expect(kept.map((s) => s.id).sort()).toEqual(
            ['l-skip-new', 'p-fill', 'p-skip-new'].sort()
        );
    });

    it('defaults the unentered window to 200', () => {
        expect(UNENTERED_TRADE_LIMIT).toBe(200);
    });
});
