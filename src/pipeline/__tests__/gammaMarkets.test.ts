import { interleaveByGame, rotateSlice, type GammaMarketRef } from '../gammaMarkets';

function market(slug: string): GammaMarketRef {
    return { conditionId: slug, slug };
}

describe('esports market rotation', () => {
    it('interleaves games so one title does not fill the window', () => {
        const mixed = interleaveByGame([
            market('cs2-a'),
            market('cs2-b'),
            market('cs2-c'),
            market('lol-a'),
            market('dota2-a'),
        ]);
        expect(mixed.slice(0, 3).map((m) => m.slug)).toEqual(['cs2-a', 'lol-a', 'dota2-a']);
    });

    it('rotates a window through the full list', () => {
        const markets = ['a', 'b', 'c', 'd'].map(market);
        const first = rotateSlice(markets, 0, 2);
        expect(first.items.map((m) => m.slug)).toEqual(['a', 'b']);
        const second = rotateSlice(markets, first.nextCursor, 2);
        expect(second.items.map((m) => m.slug)).toEqual(['c', 'd']);
        expect(second.nextCursor).toBe(0);
    });
});
