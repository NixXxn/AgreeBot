import {
  classifyActivityPage,
  traderActivityStatus,
} from '../../../web/src/lib/inactiveTraders';

describe('inactive traders', () => {
  const now = Date.parse('2026-12-14T12:00:00Z');
  const day = 86_400_000;

  it('treats a trade inside 7 days as active', () => {
    expect(traderActivityStatus((now - 6 * day) / 1000, now)).toBe('active');
    expect(classifyActivityPage(1)).toBe('active');
  });

  it('treats a trade older than 7 days, or none, as inactive', () => {
    expect(traderActivityStatus((now - 8 * day) / 1000, now)).toBe('inactive');
    expect(traderActivityStatus(0, now)).toBe('inactive');
    expect(classifyActivityPage(0)).toBe('inactive');
  });

  it('keeps a wallet when the lookup failed', () => {
    expect(traderActivityStatus(null, now)).toBe('unknown');
    expect(classifyActivityPage(null)).toBe('unknown');
  });
});
