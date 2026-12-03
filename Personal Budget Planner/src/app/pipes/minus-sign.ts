import { Pipe, PipeTransform } from '@angular/core';

/**
 * Swaps the leading hyphen of a formatted negative number for a true minus
 * sign (U+2212), the one transaction rows use. Chain it after the number
 * pipes: `{{ net | currency | minusSign }}` gives "−$12.50".
 */
@Pipe({ name: 'minusSign' })
export class MinusSignPipe implements PipeTransform {
  transform(value: string | null | undefined): string {
    return (value ?? '').replace(/^-/, '−');
  }
}
