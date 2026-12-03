import {
  categoryColor,
  categoryIcon,
  EXPENSE_CATEGORIES,
  findCategory,
  INCOME_CATEGORIES,
  otherCategory,
} from './category';

const OVER_BUDGET_RED = '#e11d48';

/** Hue in degrees (0-360) of a #rrggbb colour. */
function hue(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  const max = Math.max(r, g, b);
  const d = max - Math.min(r, g, b);
  if (d === 0) return 0;
  const h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return (h * 60 + 360) % 360;
}

function hueGap(a: string, b: string): number {
  const d = Math.abs(hue(a) - hue(b));
  return Math.min(d, 360 - d);
}

describe('category lookups', () => {
  it("tells income 'Other' from expense 'Other'", () => {
    expect(categoryIcon('Other', 'income')).toBe('💰');
    expect(categoryIcon('Other', 'expense')).toBe('📦');
    expect(categoryIcon('Other')).toBe('📦');
    expect(findCategory('Other', 'income')?.type).toBe('income');
  });

  it('does not match a category of the other type', () => {
    expect(findCategory('Salary', 'expense')).toBeUndefined();
    expect(findCategory('Salary', 'income')?.icon).toBe('💼');
  });

  it("falls back to the 'Other' icon and colour of the given type for unknown names", () => {
    expect(categoryIcon('Pets', 'income')).toBe('💰');
    expect(categoryIcon('Pets', 'expense')).toBe('📦');
    expect(categoryIcon('Pets')).toBe('📦');
    expect(categoryColor('Pets')).toBe(otherCategory('expense').color);
  });

  it('otherCategory returns the catch-all of each type', () => {
    expect(otherCategory('income')).toEqual(INCOME_CATEGORIES.find((c) => c.name === 'Other'));
    expect(otherCategory('expense')).toEqual(EXPENSE_CATEGORIES.find((c) => c.name === 'Other'));
  });
});

describe('category colours', () => {
  it('gives Health a non-red hue, distinct from over-budget red, Transport and Freelance', () => {
    const health = categoryColor('Health', 'expense');
    expect(health).not.toBe('#ef4444');
    expect(hueGap(health, OVER_BUDGET_RED)).toBeGreaterThan(60);
    expect(hueGap(health, categoryColor('Transport', 'expense'))).toBeGreaterThan(40);
    expect(hueGap(health, categoryColor('Freelance', 'income'))).toBeGreaterThan(40);
  });

  it('keeps expense colours unique, since they share the donut and budget bars', () => {
    const colours = EXPENSE_CATEGORIES.map((c) => c.color);
    expect(new Set(colours).size).toBe(colours.length);
  });
});
