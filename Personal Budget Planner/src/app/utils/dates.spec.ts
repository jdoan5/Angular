import {
  addMonths,
  daysInMonth,
  isISODate,
  localISODate,
  monthDate,
  monthKey,
  msUntilNextLocalMidnight,
} from './dates';

// Times are built with local constructors, so every assertion holds in any
// time zone. CI runs this file under several TZ values.

describe('localISODate', () => {
  afterEach(() => vi.useRealTimers());

  it('uses the local date late in the evening (UTC is already tomorrow west of UTC)', () => {
    expect(localISODate(new Date(2026, 10, 30, 20, 30))).toBe('2026-11-30');
  });

  it('uses the local date early in the morning (UTC is still yesterday east of UTC)', () => {
    expect(localISODate(new Date(2026, 11, 1, 8, 30))).toBe('2026-12-01');
  });

  it('pads month and day', () => {
    expect(localISODate(new Date(2027, 0, 5, 0, 0))).toBe('2027-01-05');
  });

  it('defaults to now', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 10, 30, 23, 59, 59));
    expect(localISODate()).toBe('2026-11-30');
  });
});

describe('monthKey', () => {
  afterEach(() => vi.useRealTimers());

  it('is the local yyyy-mm', () => {
    expect(monthKey(new Date(2026, 10, 30, 23, 30))).toBe('2026-11');
    expect(monthKey(new Date(2026, 11, 1, 0, 0))).toBe('2026-12');
    expect(monthKey(new Date(2027, 0, 1, 0, 0))).toBe('2027-01');
  });

  it('defaults to now', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 11, 3, 12, 0));
    expect(monthKey()).toBe('2026-12');
  });
});

describe('addMonths', () => {
  it('crosses year boundaries in both directions', () => {
    expect(addMonths('2026-01', -1)).toBe('2025-12');
    expect(addMonths('2026-12', 1)).toBe('2027-01');
  });

  it('handles zero and multi-year steps', () => {
    expect(addMonths('2026-05', 0)).toBe('2026-05');
    expect(addMonths('2026-03', -15)).toBe('2024-12');
    expect(addMonths('2026-03', 24)).toBe('2028-03');
  });

  it('rejects a malformed key', () => {
    expect(() => addMonths('2026-13', 1)).toThrow(RangeError);
    expect(() => addMonths('2026-1', 1)).toThrow(RangeError);
    expect(() => addMonths('soon', 1)).toThrow(RangeError);
  });
});

describe('daysInMonth', () => {
  it('knows February in common and leap years', () => {
    expect(daysInMonth('2027-02')).toBe(28);
    expect(daysInMonth('2028-02')).toBe(29);
    expect(daysInMonth('2100-02')).toBe(28);
    expect(daysInMonth('2000-02')).toBe(29);
  });

  it('knows 30- and 31-day months', () => {
    expect(daysInMonth('2026-04')).toBe(30);
    expect(daysInMonth('2026-11')).toBe(30);
    expect(daysInMonth('2026-12')).toBe(31);
    expect(daysInMonth('2027-01')).toBe(31);
  });
});

describe('monthDate', () => {
  it('is local midnight on the 1st', () => {
    const d = monthDate('2026-11');
    expect([d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes()]).toEqual([2026, 10, 1, 0, 0]);
    expect(localISODate(monthDate('2025-12'))).toBe('2025-12-01');
  });

  it('keeps years 0001-0099 (new Date(26, …) would mean 1926)', () => {
    const d = monthDate('0026-12');
    expect([d.getFullYear(), d.getMonth(), d.getDate(), d.getHours()]).toEqual([26, 11, 1, 0]);
    expect(localISODate(monthDate('0001-01'))).toBe('1-01-01');
  });
});

describe('msUntilNextLocalMidnight', () => {
  it('counts to the next local midnight', () => {
    expect(msUntilNextLocalMidnight(new Date(2026, 10, 30, 23, 30))).toBe(30 * 60 * 1000);
    expect(msUntilNextLocalMidnight(new Date(2026, 11, 3, 0, 0))).toBe(24 * 60 * 60 * 1000);
  });

  it('lands on local midnight of the next day, including on DST change days', () => {
    // US and EU daylight-saving switches in 2026, plus ordinary days.
    const days = [
      new Date(2026, 2, 8, 12, 0),
      new Date(2026, 2, 29, 12, 0),
      new Date(2026, 9, 25, 12, 0),
      new Date(2026, 10, 1, 12, 0),
      new Date(2026, 10, 30, 20, 30),
      new Date(2026, 11, 31, 23, 59, 59, 999),
    ];
    for (const now of days) {
      const next = new Date(now.getTime() + msUntilNextLocalMidnight(now));
      const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
      expect(localISODate(next)).toBe(localISODate(tomorrow));
      expect(next.getTime()).toBe(tomorrow.getTime());
    }
  });

  it('is always positive', () => {
    expect(msUntilNextLocalMidnight(new Date(2026, 11, 31, 23, 59, 59, 999))).toBe(1);
  });
});

describe('isISODate', () => {
  it('accepts real calendar dates', () => {
    expect(isISODate('2026-12-03')).toBe(true);
    expect(isISODate('2028-02-29')).toBe(true);
  });

  it('rejects anything else', () => {
    for (const bad of ['2026-02-29', '2026-13-01', '2026-00-10', '2026-04-31', '2026-1-01', '2026-12-03T10:00', '', 20261203, null, undefined]) {
      expect(isISODate(bad)).toBe(false);
    }
  });
});
