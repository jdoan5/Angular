import { APP_BASE_HREF } from '@angular/common';
import { Component, NgZone, ɵNoopNgZone as NoopNgZone } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router, Routes } from '@angular/router';

import { appConfig, CHUNK_RELOAD_KEY, isChunkLoadError, PAGE_LOAD } from './app.config';

@Component({ template: '' })
class Blank {}

// What Chrome rejects a lazy route's import() with after a deploy removed the chunk.
const staleChunk = () =>
  new TypeError('Failed to fetch dynamically imported module: https://example.test/chunk-OLD.js');

const testRoutes: Routes = [
  { path: 'ok', component: Blank },
  { path: 'stale', loadComponent: () => Promise.reject(staleChunk()) },
  { path: 'broken', loadComponent: () => Promise.reject(new Error('boom')) },
];

describe('isChunkLoadError', () => {
  it('recognises the import() failures of Chrome, Firefox and Safari', () => {
    expect(isChunkLoadError(staleChunk())).toBe(true);
    expect(
      isChunkLoadError(
        new TypeError('error loading dynamically imported module: https://x/chunk-A.js'),
      ),
    ).toBe(true);
    expect(isChunkLoadError(new TypeError('Importing a module script failed.'))).toBe(true);
  });

  it('ignores other errors and non-errors', () => {
    expect(isChunkLoadError(new Error('boom'))).toBe(false);
    expect(isChunkLoadError(new TypeError('Failed to fetch'))).toBe(false);
    expect(isChunkLoadError('Failed to fetch dynamically imported module')).toBe(false);
    expect(isChunkLoadError(null)).toBe(false);
    expect(isChunkLoadError(undefined)).toBe(false);
  });
});

describe('appConfig', () => {
  let pageLoad: ReturnType<typeof vi.fn<(url: string) => void>>;
  let router: Router;

  const go = (url: string) =>
    router.navigateByUrl(url).then(
      (ok) => (ok ? 'ok' : 'cancelled'),
      () => 'error',
    );

  beforeEach(() => {
    sessionStorage.clear();
    pageLoad = vi.fn<(url: string) => void>();
    TestBed.configureTestingModule({
      providers: [
        ...appConfig.providers,
        // index.html has <base href="/">.
        { provide: APP_BASE_HREF, useValue: '/' },
        { provide: PAGE_LOAD, useValue: pageLoad },
      ],
    });
    router = TestBed.inject(Router);
    router.resetConfig(testRoutes);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    sessionStorage.clear();
  });

  it('is zoneless, and the test build loads no zone.js', () => {
    // provideZoneChangeDetection would give a real NgZone here.
    expect(TestBed.inject(NgZone)).toBeInstanceOf(NoopNgZone);
    expect((globalThis as { Zone?: unknown }).Zone).toBeUndefined();
  });

  it('loads the target URL once when a lazy chunk is missing', async () => {
    expect(await go('/stale?add=1')).toBe('error');
    expect(pageLoad).toHaveBeenCalledTimes(1);
    expect(pageLoad).toHaveBeenCalledWith('/stale?add=1');
    expect(sessionStorage.getItem(CHUNK_RELOAD_KEY)).toBe('/stale?add=1');

    // The reloaded page fails the same way: no second reload.
    expect(await go('/stale')).toBe('error');
    expect(pageLoad).toHaveBeenCalledTimes(1);
  });

  it('re-arms the reload after a successful navigation', async () => {
    await go('/stale');
    expect(pageLoad).toHaveBeenCalledTimes(1);

    expect(await go('/ok')).toBe('ok');
    expect(sessionStorage.getItem(CHUNK_RELOAD_KEY)).toBeNull();

    await go('/stale');
    expect(pageLoad).toHaveBeenCalledTimes(2);
  });

  it('leaves other navigation errors alone', async () => {
    expect(await go('/broken')).toBe('error');
    expect(pageLoad).not.toHaveBeenCalled();
    expect(sessionStorage.getItem(CHUNK_RELOAD_KEY)).toBeNull();
  });

  it('does not reload while the browser is offline', async () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    expect(await go('/stale')).toBe('error');
    expect(pageLoad).not.toHaveBeenCalled();
    expect(sessionStorage.getItem(CHUNK_RELOAD_KEY)).toBeNull();
  });

  it('does not reload when sessionStorage refuses the guard flag', async () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('blocked', 'SecurityError');
    });
    expect(await go('/stale')).toBe('error');
    expect(pageLoad).not.toHaveBeenCalled();
  });
});
