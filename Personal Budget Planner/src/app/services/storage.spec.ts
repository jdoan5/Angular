import { TestBed } from '@angular/core/testing';
import { StorageService } from './storage';

const KEY = 'pbp.test';

describe('StorageService', () => {
  let storage: StorageService;

  beforeEach(() => {
    localStorage.clear();
    storage = TestBed.inject(StorageService);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
  });

  describe('read', () => {
    it('reports a missing key as absent', () => {
      expect(storage.read(KEY)).toEqual({ state: 'absent' });
      expect(storage.problem()).toBe('none');
    });

    it('parses stored JSON, including an empty array and null', () => {
      localStorage.setItem(KEY, '[{"a":1}]');
      expect(storage.read(KEY)).toEqual({ state: 'ok', value: [{ a: 1 }], raw: '[{"a":1}]' });
      localStorage.setItem(KEY, '[]');
      expect(storage.read(KEY)).toEqual({ state: 'ok', value: [], raw: '[]' });
      localStorage.setItem(KEY, 'null');
      expect(storage.read(KEY)).toEqual({ state: 'ok', value: null, raw: 'null' });
      expect(storage.problem()).toBe('none');
    });

    it('keeps a copy of unparseable JSON under <key>.corrupt and reports recovered', () => {
      const truncated = '[{"id":"a","type":"income","amount":12';
      localStorage.setItem(KEY, truncated);

      expect(storage.read(KEY)).toEqual({ state: 'corrupt', raw: truncated });
      expect(localStorage.getItem(`${KEY}.corrupt`)).toBe(truncated);
      // The original is left in place; only the caller's next save replaces it.
      expect(localStorage.getItem(KEY)).toBe(truncated);
      expect(storage.problem()).toBe('recovered');
    });

    it('reports unavailable (not absent) when the browser blocks reads', () => {
      vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
        throw new DOMException('blocked', 'SecurityError');
      });
      expect(storage.read(KEY)).toEqual({ state: 'unavailable' });
      expect(storage.problem()).toBe('unavailable');
    });

    it('will not write a key whose read failed until a read of it succeeds', () => {
      localStorage.setItem(KEY, '[1]');
      const getItem = vi.spyOn(Storage.prototype, 'getItem').mockImplementationOnce(() => {
        throw new DOMException('busy', 'UnknownError');
      });
      expect(storage.read(KEY)).toEqual({ state: 'unavailable' });

      expect(storage.set(KEY, [2])).toBe(false);
      expect(localStorage.getItem(KEY)).toBe('[1]');
      expect(storage.problem()).toBe('unavailable');
      // Other keys still save.
      expect(storage.set('pbp.other', 1)).toBe(true);
      expect(storage.problem()).toBe('unavailable');

      getItem.mockRestore();
      expect(storage.read(KEY)).toEqual({ state: 'ok', value: [1], raw: '[1]' });
      expect(storage.problem()).toBe('none');
      expect(storage.set(KEY, [2])).toBe(true);
      expect(localStorage.getItem(KEY)).toBe('[2]');
    });

    it('markReadable lets a key be written again', () => {
      vi.spyOn(Storage.prototype, 'getItem').mockImplementationOnce(() => {
        throw new DOMException('busy', 'UnknownError');
      });
      storage.read(KEY);
      storage.markReadable(KEY);
      expect(storage.problem()).toBe('none');
      expect(storage.set(KEY, 1)).toBe(true);
    });
  });

  describe('parse', () => {
    it('treats null (a removed key) as absent and bad JSON as corrupt', () => {
      expect(storage.parse(KEY, null)).toEqual({ state: 'absent' });
      expect(storage.parse(KEY, '{"x":')).toEqual({ state: 'corrupt', raw: '{"x":' });
      expect(localStorage.getItem(`${KEY}.corrupt`)).toBe('{"x":');
    });
  });

  describe('set', () => {
    it('saves JSON and returns true', () => {
      expect(storage.set(KEY, [1, 2])).toBe(true);
      expect(localStorage.getItem(KEY)).toBe('[1,2]');
      expect(storage.problem()).toBe('none');
    });

    it('returns false and reports unavailable when the browser refuses, then recovers on the next good save', () => {
      const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
        throw new DOMException('full', 'QuotaExceededError');
      });
      expect(storage.set(KEY, [1])).toBe(false);
      expect(storage.problem()).toBe('unavailable');

      setItem.mockRestore();
      expect(storage.set(KEY, [1])).toBe(true);
      expect(storage.problem()).toBe('none');
    });

    it('stays unavailable while any key is failing', () => {
      const real = Storage.prototype.setItem;
      vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
        if (k === 'pbp.bad') throw new DOMException('full', 'QuotaExceededError');
        real.call(this, k, v);
      });
      expect(storage.set('pbp.bad', 1)).toBe(false);
      expect(storage.set(KEY, 1)).toBe(true);
      expect(storage.problem()).toBe('unavailable');
    });
  });

  describe('get', () => {
    it('returns the value, or the fallback when absent or unreadable', () => {
      expect(storage.get(KEY, { a: 0 })).toEqual({ a: 0 });
      localStorage.setItem(KEY, '{"a":1}');
      expect(storage.get(KEY, { a: 0 })).toEqual({ a: 1 });
      localStorage.setItem(KEY, '{"a":');
      expect(storage.get(KEY, { a: 0 })).toEqual({ a: 0 });
      // Bad JSON in a small value is not worth a notice.
      expect(storage.problem()).toBe('none');
      expect(localStorage.getItem(`${KEY}.corrupt`)).toBeNull();
    });

    it('blocks writes to the key when the read throws, like read()', () => {
      vi.spyOn(Storage.prototype, 'getItem').mockImplementationOnce(() => {
        throw new DOMException('busy', 'UnknownError');
      });
      expect(storage.get(KEY, 'fallback')).toBe('fallback');
      expect(storage.problem()).toBe('unavailable');
      expect(storage.set(KEY, 'x')).toBe(false);
      expect(storage.get(KEY, 'fallback')).toBe('fallback');
      expect(storage.set(KEY, 'x')).toBe(true);
    });
  });

  describe('problem', () => {
    it('ranks unavailable above recovered', () => {
      storage.keepCopy(KEY, 'raw');
      expect(storage.problem()).toBe('recovered');
      vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
        throw new DOMException('full', 'QuotaExceededError');
      });
      storage.set(KEY, 1);
      expect(storage.problem()).toBe('unavailable');
    });
  });
});
