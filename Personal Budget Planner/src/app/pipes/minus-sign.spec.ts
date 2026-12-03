import { CurrencyPipe, DecimalPipe } from '@angular/common';
import { MinusSignPipe } from './minus-sign';

describe('MinusSignPipe', () => {
  const minus = new MinusSignPipe();
  const currency = new CurrencyPipe('en-US', 'USD');
  const decimal = new DecimalPipe('en-US');

  it('turns the leading hyphen of a negative amount into U+2212', () => {
    expect(minus.transform(currency.transform(-97449.9))).toBe('−$97,449.90');
    expect(minus.transform(decimal.transform(-2030, '1.0-0'))).toBe('−2,030');
  });

  it('leaves positive amounts, zero and empty values alone', () => {
    expect(minus.transform(currency.transform(5215.2))).toBe('$5,215.20');
    expect(minus.transform(currency.transform(0))).toBe('$0.00');
    expect(minus.transform(null)).toBe('');
    expect(minus.transform(undefined)).toBe('');
  });
});
