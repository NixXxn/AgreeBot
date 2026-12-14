import { planWebhookWalletSync } from '../graviaClient';

const wallet = '0xabcabcabcabcabcabcabcabcabcabcabcabcabca';

describe('Gravia webhook wallet sync', () => {
    it('does not replace filters on a close_to_bond subscription', () => {
        const plan = planWebhookWalletSync(
            {
                event: 'close_to_bond',
                status: 'disabled',
                filters: { min_price: 0.9, max_price: 0.1, trigger_mode: 'crossing' },
            },
            [wallet]
        );
        expect(plan.action).toBe('skip');
        if (plan.action === 'skip') {
            expect(plan.message).toContain('close_to_bond');
            expect(plan.message).toContain('left unchanged');
        }
    });

    it('updates trader_new_trade wallets and keeps that event’s other filters', () => {
        const plan = planWebhookWalletSync(
            {
                event: 'trader_new_trade',
                filters: { min_usd_value: 30, wallet_addresses: ['0xold'], trigger_mode: 'crossing' },
            },
            [wallet]
        );
        expect(plan.action).toBe('update');
        if (plan.action === 'update') {
            expect(plan.filters.wallet_addresses).toEqual([wallet]);
            expect(plan.filters.min_usd_value).toBe(30);
            expect(plan.filters.trigger_mode).toBeUndefined();
        }
    });
});
