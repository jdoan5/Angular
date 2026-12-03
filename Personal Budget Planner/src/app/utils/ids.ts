let counter = 0;

/**
 * A unique id for a new record.
 *
 * Uses `crypto.randomUUID()` where it exists. It is missing on pages served
 * over plain http from a LAN address (e.g. `ng serve --host` opened on an
 * iPad) and in older browsers, so fall back to time + random + a counter.
 */
export function newId(): string {
  const c: Partial<Crypto> | undefined = globalThis.crypto;
  if (typeof c?.randomUUID === 'function') {
    return c.randomUUID();
  }
  counter = (counter + 1) % 1_679_616; // 36^4
  return `${Date.now().toString(36)}-${randomPart()}-${counter.toString(36).padStart(4, '0')}`;
}

function randomPart(): string {
  const c: Partial<Crypto> | undefined = globalThis.crypto;
  if (typeof c?.getRandomValues === 'function') {
    const bytes = c.getRandomValues(new Uint8Array(5));
    return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  }
  return Math.random().toString(36).slice(2, 10).padEnd(8, '0');
}
