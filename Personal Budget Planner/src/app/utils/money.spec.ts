import { boundedCents, fromCents, MAX_CENTS, roundMoney, sumCents, toCents } from './money';

describe('sumCents', () => {
  it('adds 18.03 + 49.99 + 31.98 to exactly 10000 cents in any order', () => {
    // The plain float sum is order-dependent, which is the bug this guards against.
    expect(18.03 + 49.99 + 31.98).not.toBe(100);
    expect(sumCents([18.03, 49.99, 31.98])).toBe(10000);
    expect(sumCents([31.98, 49.99, 18.03])).toBe(10000);
    expect(sumCents([49.99, 31.98, 18.03])).toBe(10000);
  });

  it('is 0 for an empty list', () => {
    expect(sumCents([])).toBe(0);
  });

  it('returns whole cents', () => {
    expect(Number.isInteger(sumCents([0.1, 0.2, 7.02, 187.96, 5.02]))).toBe(true);
    expect(sumCents([7.02, 187.96, 5.02])).toBe(20000);
  });
});

describe('toCents', () => {
  it('rounds to whole cents, half away from zero', () => {
    expect(toCents(4200)).toBe(420000);
    expect(toCents(18.03)).toBe(1803);
    expect(toCents(10.005)).toBe(1001);
    expect(toCents(1.005)).toBe(101);
    expect(toCents(10.004)).toBe(1000);
    expect(toCents(-10.005)).toBe(-1001);
    expect(toCents(0.1 + 0.2)).toBe(30);
  });

  it('never returns -0', () => {
    expect(Object.is(toCents(-0.001), 0)).toBe(true);
    expect(Object.is(toCents(-0), 0)).toBe(true);
  });

  it('passes non-finite values through for callers to reject', () => {
    expect(toCents(NaN)).toBeNaN();
    expect(toCents(Infinity)).toBe(Infinity);
  });
});

describe('fromCents / roundMoney', () => {
  it('converts cents back to dollars', () => {
    expect(fromCents(10001)).toBe(100.01);
    expect(fromCents(0)).toBe(0);
  });

  it('rounds dollar amounts to cents', () => {
    expect(roundMoney(10.005)).toBe(10.01);
    expect(roundMoney(0.1 + 0.2)).toBe(0.3);
    expect(roundMoney(100.00000000000001)).toBe(100);
    expect(roundMoney(0.1 + 0.2 - 0.3)).toBe(0);
  });
});

describe('boundedCents', () => {
  it('is whole cents for amounts under $1,000,000,000 either way', () => {
    expect(boundedCents(10.005)).toBe(1001);
    expect(boundedCents(999999999.99)).toBe(MAX_CENTS - 1);
    expect(boundedCents(-999999999.99)).toBe(-(MAX_CENTS - 1));
    expect(boundedCents(0)).toBe(0);
  });

  it('is null for $1,000,000,000 or more, and for what rounds up to it', () => {
    expect(boundedCents(1e9)).toBeNull();
    expect(boundedCents(999999999.995)).toBeNull();
    expect(boundedCents(-1e9)).toBeNull();
  });

  it('is null for non-finite values and for finite values whose cents overflow', () => {
    expect(toCents(1e307)).toBe(Infinity); // why the rounded value is checked
    expect(boundedCents(1e307)).toBeNull();
    expect(boundedCents(Number.MAX_VALUE)).toBeNull();
    expect(boundedCents(NaN)).toBeNull();
    expect(boundedCents(Infinity)).toBeNull();
    expect(boundedCents(-Infinity)).toBeNull();
  });
});
