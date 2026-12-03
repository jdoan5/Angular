import { DOCUMENT, Location } from '@angular/common';
import {
  ApplicationConfig,
  DestroyRef,
  InjectionToken,
  inject,
  provideAppInitializer,
  provideBrowserGlobalErrorListeners,
  provideZonelessChangeDetection,
} from '@angular/core';
import {
  NavigationEnd,
  NavigationError,
  Router,
  provideRouter,
  withNavigationErrorHandler,
} from '@angular/router';

import { routes } from './app.routes';

/**
 * Set in sessionStorage just before the one reload that a failed lazy-route
 * import may trigger, and removed after the next successful navigation.
 */
export const CHUNK_RELOAD_KEY = 'pbp.chunkReload';

/**
 * What each browser's import() rejects with when a lazy chunk can't be loaded
 * (missing file, wrong MIME type or network error):
 * Chrome and Edge, Firefox, then Safari.
 */
const CHUNK_LOAD_ERROR =
  /Failed to fetch dynamically imported module|error loading dynamically imported module|Importing a module script failed/i;

export function isChunkLoadError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('message' in error)) return false;
  return CHUNK_LOAD_ERROR.test(String(error.message));
}

/** Does a full page load of a URL. A token so specs can swap it out. */
export const PAGE_LOAD = new InjectionToken<(url: string) => void>('PAGE_LOAD', {
  providedIn: 'root',
  factory: () => {
    const win = inject(DOCUMENT).defaultView;
    return (url: string) => win?.location.assign(url);
  },
});

/** sessionStorage, or null where the browser blocks it (reading it can throw). */
function sessionStore(): Storage | null {
  try {
    return inject(DOCUMENT).defaultView?.sessionStorage ?? null;
  } catch {
    return null;
  }
}

/**
 * After a deploy, a tab opened earlier still asks for the old chunk file names,
 * which are gone, so the first visit to a lazy route fails and the click does
 * nothing. Load the target URL from the server once instead, which picks up the
 * new index.html and chunk names.
 *
 * Never loops: the reload happens only if the sessionStorage flag can be set
 * and wasn't already set, and the flag is cleared only by a successful
 * navigation. Offline, the page is left alone, since a reload would replace it
 * with the browser's offline page.
 */
export function reloadOnceOnChunkLoadError(event: NavigationError): void {
  if (!isChunkLoadError(event.error)) return;
  if (inject(DOCUMENT).defaultView?.navigator.onLine === false) return;
  const storage = sessionStore();
  if (!storage) return;
  try {
    if (storage.getItem(CHUNK_RELOAD_KEY) !== null) return;
    storage.setItem(CHUNK_RELOAD_KEY, event.url);
  } catch {
    return;
  }
  inject(PAGE_LOAD)(inject(Location).prepareExternalUrl(event.url));
}

/** Re-arms the one reload once a navigation has worked again. */
function clearChunkReloadFlagAfterNavigation(): void {
  const storage = sessionStore();
  if (!storage) return;
  const subscription = inject(Router).events.subscribe((event) => {
    if (!(event instanceof NavigationEnd)) return;
    try {
      storage.removeItem(CHUNK_RELOAD_KEY);
    } catch {
      // Storage went away mid-session: there is no flag to clear.
    }
  });
  inject(DestroyRef).onDestroy(() => subscription.unsubscribe());
}

export const appConfig: ApplicationConfig = {
  providers: [
    provideBrowserGlobalErrorListeners(),
    // Zoneless is Angular 22's default; say so here. All UI state is signals,
    // and TestBed always runs zoneless, so specs and production now match.
    provideZonelessChangeDetection(),
    provideRouter(routes, withNavigationErrorHandler(reloadOnceOnChunkLoadError)),
    provideAppInitializer(clearChunkReloadFlagAfterNavigation),
  ],
};
