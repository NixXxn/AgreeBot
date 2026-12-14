import { walletsFromTrades } from '../marketTraders';

const wallet = '0xabcabcabcabcabcabcabcabcabcabcabcabcabca';

describe('CS2 trade seeding', () => {
    it('keeps wallets whose fill is at least the minimum', () => {
        const found = walletsFromTrades(
            {
                data: [
                    { proxy_wallet: wallet, size: 100, price: 0.4 },
                    { proxy_wallet: '0x1111111111111111111111111111111111111111', size: 10, price: 0.5 },
                    { proxyWallet: wallet.toUpperCase(), size: 40, price: 1 },
                ],
            },
            30
        );
        expect(found).toEqual([wallet]);
    });

    it('drops rows with no notional', () => {
        expect(walletsFromTrades({ data: [{ proxy_wallet: wallet }] }, 30)).toEqual([]);
    });
});
