import { newId } from './ids';

describe('newId', () => {
  const realCrypto = globalThis.crypto;

  afterEach(() => vi.unstubAllGlobals());

  it('uses crypto.randomUUID when it exists', () => {
    vi.stubGlobal('crypto', {
      randomUUID: () => '123e4567-e89b-42d3-a456-426614174000',
      getRandomValues: realCrypto.getRandomValues.bind(realCrypto),
    });
    expect(newId()).toBe('123e4567-e89b-42d3-a456-426614174000');
  });

  it('falls back when randomUUID is missing (http page on a LAN address)', () => {
    vi.stubGlobal('crypto', { randomUUID: undefined, getRandomValues: realCrypto.getRandomValues.bind(realCrypto) });
    const ids = new Set(Array.from({ length: 1000 }, () => newId()));
    expect(ids.size).toBe(1000);
    for (const id of ids) {
      expect(id).toMatch(/^[0-9a-z]+-[0-9a-f]{10}-[0-9a-z]{4}$/);
    }
  });

  it('falls back when crypto is missing entirely', () => {
    vi.stubGlobal('crypto', undefined);
    const a = newId();
    const b = newId();
    expect(a).toMatch(/^[0-9a-z]+-[0-9a-z]{8}-[0-9a-z]{4}$/);
    expect(a).not.toBe(b);
  });
});
