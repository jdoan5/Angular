import { DOCUMENT } from '@angular/common';
import { computed, inject, Injectable, signal } from '@angular/core';

/** What `StorageService.read()` found under a key. */
export type StorageRead =
  | { state: 'absent' }
  /**
   * The browser threw while reading. Data may be there, so the key is not
   * written again until a read of it succeeds (see `set`).
   */
  | { state: 'unavailable' }
  /** `raw` is the stored string, kept so callers can back it up if they drop data. */
  | { state: 'ok'; value: unknown; raw: string }
  /** Not valid JSON. `raw` has already been copied to `${key}.corrupt`. */
  | { state: 'corrupt'; raw: string };

/**
 * - `none`: everything is fine.
 * - `unavailable`: the browser refused to read or save (private mode, blocked
 *   site data, quota full). Changes made now may not survive a reload.
 * - `recovered`: saved data could not be read in full. The app started from
 *   what it could read and kept a copy of the original under `<key>.corrupt`.
 */
export type StorageProblem = 'none' | 'unavailable' | 'recovered';

/** Suffix of the key that keeps a copy of unreadable data. */
export const CORRUPT_SUFFIX = '.corrupt';

/** Fail-safe wrapper around `localStorage` that (de)serialises JSON. */
@Injectable({ providedIn: 'root' })
export class StorageService {
  private readonly win = inject(DOCUMENT).defaultView;

  /** Keys whose last read threw. Cleared only by a successful read or a change from another tab. */
  private readonly unreadableKeys = signal<ReadonlySet<string>>(new Set());
  /** Keys whose last write threw. Cleared by a successful write. */
  private readonly unwritableKeys = signal<ReadonlySet<string>>(new Set());
  private readonly recovered = signal(false);

  /** The most serious storage problem seen in this session. */
  readonly problem = computed<StorageProblem>(() => {
    if (this.unreadableKeys().size > 0 || this.unwritableKeys().size > 0) return 'unavailable';
    return this.recovered() ? 'recovered' : 'none';
  });

  /**
   * Reads and parses `key`. When the browser throws, this reports
   * `unavailable`, flags `problem`, and blocks writes to `key` until a later
   * read succeeds, so data that couldn't be read is never replaced.
   */
  read(key: string): StorageRead {
    let raw: string | null;
    try {
      raw = this.localStorage().getItem(key);
    } catch {
      this.unreadableKeys.set(withKey(this.unreadableKeys(), key, true));
      return { state: 'unavailable' };
    }
    this.markReadable(key);
    return this.parse(key, raw);
  }

  /**
   * Clears the read failure for `key`. Call it after taking in a value of
   * `key` from another tab, since memory then matches what is saved.
   */
  markReadable(key: string): void {
    this.unreadableKeys.set(withKey(this.unreadableKeys(), key, false));
  }

  /**
   * Parses a raw string as stored under `key` (e.g. a `StorageEvent.newValue`).
   * Invalid JSON is copied to `${key}.corrupt` before this returns.
   */
  parse(key: string, raw: string | null): StorageRead {
    if (raw === null) return { state: 'absent' };
    try {
      return { state: 'ok', value: JSON.parse(raw), raw };
    } catch {
      this.keepCopy(key, raw);
      return { state: 'corrupt', raw };
    }
  }

  /**
   * Simple read for small values: the parsed value, or `fallback` if absent or
   * unreadable. Unlike `read`, bad JSON is not copied or reported.
   */
  get<T>(key: string, fallback: T): T {
    let raw: string | null;
    try {
      raw = this.localStorage().getItem(key);
    } catch {
      this.unreadableKeys.set(withKey(this.unreadableKeys(), key, true));
      return fallback;
    }
    this.markReadable(key);
    if (raw === null) return fallback;
    try {
      return JSON.parse(raw) as T;
    } catch {
      return fallback;
    }
  }

  /**
   * Saves `value` as JSON. Returns false (and flags `unavailable`) if the
   * browser refused, or without trying if the last read of `key` failed.
   */
  set(key: string, value: unknown): boolean {
    if (this.unreadableKeys().has(key)) return false;
    try {
      this.localStorage().setItem(key, JSON.stringify(value));
      this.markWritable(key, true);
      return true;
    } catch {
      this.markWritable(key, false);
      return false;
    }
  }

  /**
   * Copies `raw` to `${key}.corrupt` and flags `problem` as `recovered`. Call
   * this before overwriting data that could only be read in part.
   */
  keepCopy(key: string, raw: string): void {
    this.recovered.set(true);
    const copyKey = key + CORRUPT_SUFFIX;
    try {
      this.localStorage().setItem(copyKey, raw);
      this.markWritable(copyKey, true);
    } catch {
      this.markWritable(copyKey, false);
    }
  }

  /** The window's `localStorage`. Throws where there is none or access is blocked. */
  localStorage(): Storage {
    const storage = this.win?.localStorage;
    if (!storage) throw new Error('localStorage is not available');
    return storage;
  }

  private markWritable(key: string, writable: boolean): void {
    this.unwritableKeys.set(withKey(this.unwritableKeys(), key, !writable));
  }
}

/** `keys` with `key` added (`present`) or removed; the same set when nothing changes. */
function withKey(keys: ReadonlySet<string>, key: string, present: boolean): ReadonlySet<string> {
  if (keys.has(key) === present) return keys;
  const next = new Set(keys);
  if (present) next.add(key);
  else next.delete(key);
  return next;
}
