/** Deposit-wallet (POLY_1271) orders fail this way when signed on the wrong exchange domain. */
export const isPoly1271HashMismatch = (message: string | undefined): boolean =>
    !!message && /poly_1271/i.test(message) && /does not match order hash/i.test(message);

export type ExchangeVersion = 1 | 2 | 3;

/**
 * Protocol V2 markets verify POLY_1271 against ExchangeV3 (domain version "3").
 * The client otherwise signs with the cached global version (usually "2"), and
 * the CLOB rejects it with "signature does not match order hash" without the
 * order_version_mismatch string the SDK retries on. Try V3, then V2.
 */
export async function postOrderWithDomainFallback<T>(
    label: string,
    post: (version?: ExchangeVersion) => Promise<T>,
    readError: (response: T) => string | undefined,
    warn: (message: string) => void = () => undefined
): Promise<T> {
    const versions: Array<ExchangeVersion | undefined> = [undefined, 3, 2];
    let last!: T;
    for (let i = 0; i < versions.length; i++) {
        const version = versions[i];
        if (i > 0) {
            warn(`POLY_1271 hash mismatch — resigning ${label} on exchange version ${version}`);
        }
        try {
            last = await post(version);
        } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            if (!isPoly1271HashMismatch(msg) || i === versions.length - 1) throw error;
            continue;
        }
        if (!isPoly1271HashMismatch(readError(last))) return last;
    }
    return last;
}
