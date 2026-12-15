import { isPoly1271HashMismatch, postOrderWithDomainFallback } from '../orderSignature';

describe('POLY_1271 domain fallback', () => {
    it('matches the CLOB hash-mismatch error', () => {
        expect(
            isPoly1271HashMismatch(
                'invalid POLY_1271 signature: signature does not match order hash'
            )
        ).toBe(true);
        expect(isPoly1271HashMismatch('not enough balance')).toBe(false);
        expect(isPoly1271HashMismatch(undefined)).toBe(false);
    });

    it('resigns on exchange v3 after a hash mismatch, then stops', async () => {
        const versions: Array<number | undefined> = [];
        const resp = await postOrderWithDomainFallback(
            'FOK buy',
            async (version) => {
                versions.push(version);
                if (version === undefined) {
                    return { success: false, error: 'invalid POLY_1271 signature: signature does not match order hash' };
                }
                return { success: true, error: undefined as string | undefined };
            },
            (response) => response.error
        );
        expect(versions).toEqual([undefined, 3]);
        expect(resp.success).toBe(true);
    });

    it('tries v2 when v3 still mismatches', async () => {
        const versions: Array<number | undefined> = [];
        await postOrderWithDomainFallback(
            'FOK buy',
            async (version) => {
                versions.push(version);
                return {
                    success: false,
                    error: 'invalid POLY_1271 signature: signature does not match order hash',
                };
            },
            (response) => response.error
        );
        expect(versions).toEqual([undefined, 3, 2]);
    });
});
