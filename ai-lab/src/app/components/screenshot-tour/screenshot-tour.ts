import { Component, DestroyRef, ElementRef, OnInit, computed, inject, input, output, signal } from '@angular/core';
import { FRAME_SIZE, IPAD_FRAME, frameDevice } from './frame';
import type { Device } from './frame';

/** A starter chip: the label the stage shows and the app it opens. */
export interface TourStarter {
  label: string;
  appId: number;
}

/** One icon in the strip (GET /api/tour). shots are the 600x1300 URLs in
 *  App Store order (600x800 iPad ones when device is 'ipad'), so frames can
 *  appear before any tour is looked up. device is missing from a strip
 *  cached before iPad tours: an iPhone. hasSnapshot: a reviewed tour exists
 *  for these exact screenshots. */
interface TourApp {
  appId: number;
  name: string;
  artwork: string;
  version: string;
  tourKey: string;
  device?: Device;
  shots: string[];
  hasSnapshot: boolean;
}

interface Callout {
  shot: number;
  box_2d: number[]; // [ymin, xmin, ymax, xmax] on 0-1000
  label: string;
  quote: string;
}

interface Tour {
  appId: number;
  name: string;
  version: string;
  tourKey: string;
  /** 'ipad' on an iPad tour; an iPhone tour has none. */
  device?: Device;
  shots: { url: string }[];
  callouts: Callout[];
  dropped: { count: number; reasons: Record<string, number> };
}

interface Receipt {
  model: string;
  ms: number;
  promptTokenCount: number;
  imageTokens: number;
  candidatesTokenCount: number;
  thoughtsTokenCount: number;
  attempts: number;
  mediaResolution: string;
  /** Set when a reviewed tour was moved over a release that left its
   *  screenshots' image data and quotes unchanged. */
  carriedFrom?: { tourKey: string; version: string; on: string };
}

type Source = 'snapshot' | 'cache' | 'live';

interface TraceStep {
  tool: string;
  args: Record<string, unknown>;
  summary: string;
  running?: boolean;
}

type TourEvent =
  | { type: 'tool-start'; tool: string; args: Record<string, unknown> }
  | { type: 'tool-end'; tool: string; summary: string }
  | { type: 'tour'; tour: Tour; receipt: Receipt; source: Source }
  | { type: 'done'; model: string }
  | { type: 'error'; error: string };

/** A callout as drawn: numbered across the whole tour, geometry in %. */
interface Pin {
  n: number;
  shot: number;
  label: string;
  quote: string;
  x: number;
  y: number;
  top: number;
  left: number;
  height: number;
  width: number;
}

/** What was on screen before 'Watch it live', restored if the live run fails
 *  so a rate-limited visitor keeps the reviewed tour instead of a blank. */
interface Shown {
  tour: Tour;
  receipt: Receipt | null;
  source: Source | null;
}

/** Where a failed 'Watch it live' goes back to: the tour it replaced, the
 *  no-tour-yet offer, or (null) the error panel. */
type Before = Shown | 'offer' | null;

// 'offer': no reviewed or cached tour for this listing; the frames show and
// 'Watch it live' waits for the visitor.
type Phase = 'strip' | 'loading' | 'offer' | 'tour' | 'error';

const SOURCE_LABEL: Record<Source, string> = {
  snapshot: 'reviewed snapshot',
  cache: 'cached live run',
  live: 'live',
};

// A missing function is served index.html by vercel.json's catch-all
// rewrite (200, text/html), so "not JSON" means the API isn't deployed here.
const UNAVAILABLE = 'The screenshot tour is not available right now.';

// The strip survives a stage switch (the component is destroyed with the
// tab), so coming back is instant. A stale entry is caught by the 409 path.
let stripCache: TourApp[] | null = null;

/** Body as JSON, or null for a platform error page / truncated body. */
async function readJson(res: Response): Promise<any> {
  const body = await res.text();
  try {
    return JSON.parse(body);
  } catch {
    return null;
  }
}

/** Enough shape to render without throwing; the server validated the rest. */
function isTour(t: any): t is Tour {
  return (
    Array.isArray(t?.callouts) &&
    Array.isArray(t?.shots) &&
    t.shots.length > 0 &&
    t.shots.every((s: any) => typeof s?.url === 'string' && s.url.startsWith('https://'))
  );
}

function isApp(a: any): a is TourApp {
  return (
    Number.isSafeInteger(a?.appId) &&
    typeof a.name === 'string' &&
    typeof a.tourKey === 'string' &&
    Array.isArray(a.shots) &&
    a.shots.every((s: unknown) => typeof s === 'string' && s.startsWith('https://'))
  );
}

/** The strip draws icons at 56px; artworkUrl512 is 14.7 KB per icon against
 *  3 KB at 128x128 (measured on Toehold), and there are 14 of them. mzstatic
 *  serves any size from the last path segment; anything else is left alone. */
export function iconUrl(artwork: string): string {
  return String(artwork ?? '').replace(/\/\d+x\d+bb\.(jpg|png|webp)$/, '/128x128bb.$1');
}

/** Callouts the server kept, numbered in callout order across all shots. The
 *  server already validated every box; this only refuses to draw NaN pins if
 *  a malformed payload ever slips through. */
export function toPins(tour: Tour | null): Pin[] {
  if (!tour || !Array.isArray(tour.callouts)) return [];
  const pins: Pin[] = [];
  for (const c of tour.callouts) {
    const b = c?.box_2d;
    if (!Number.isInteger(c?.shot) || c.shot < 0 || c.shot >= tour.shots.length) continue;
    if (!Array.isArray(b) || b.length !== 4 || !b.every((v) => Number.isFinite(v) && v >= 0 && v <= 1000)) continue;
    const [ymin, xmin, ymax, xmax] = b;
    if (ymin > ymax || xmin > xmax) continue;   // the server's own rule
    pins.push({
      n: pins.length + 1,
      shot: c.shot,
      label: String(c.label ?? ''),
      quote: String(c.quote ?? ''),
      x: (xmin + xmax) / 20,
      y: (ymin + ymax) / 20,
      top: ymin / 10,
      left: xmin / 10,
      height: (ymax - ymin) / 10,
      width: (xmax - xmin) / 10,
    });
  }
  return pins;
}

/** Parse an NDJSON byte stream into events, tolerating a line split across
 *  chunks (same reader as AgentService). */
async function* readEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<TourEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let nl: number;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line) continue;
        let event: TourEvent | null = null;
        try {
          event = JSON.parse(line) as TourEvent;
        } catch { /* corrupt line — skip; a missing 'tour' reports the drop */ }
        if (event) yield event;
      }
    }
    const rest = (buffer + decoder.decode()).trim();
    if (rest) {
      try {
        yield JSON.parse(rest) as TourEvent;
      } catch { /* truncated tail */ }
    }
  } finally {
    reader.releaseLock();
  }
}

/** Stage 5: Gemini vision over my real App Store screenshots. The server
 *  checks every callout (quote verbatim in the listing, box on the image)
 *  before this component draws a single pin. Reviewed snapshots load
 *  instantly; 'Watch it live' streams a fresh run's tool trace. */
@Component({
  selector: 'app-screenshot-tour',
  imports: [],
  templateUrl: './screenshot-tour.html',
  styleUrl: './screenshot-tour.scss',
  host: { '(document:keydown.escape)': 'closePin()' },
})
export class ScreenshotTour implements OnInit {
  readonly heading = input('');
  readonly description = input('');
  readonly starters = input<TourStarter[]>([]);
  /** From a share link or a previous visit to this tab; opened only if the
   *  strip lists it (hidden apps never are). */
  readonly initialAppId = input<number | null>(null);
  readonly appChange = output<number>();

  private readonly host: ElementRef<HTMLElement> = inject(ElementRef);

  readonly stripStatus = signal<'loading' | 'ready' | 'error'>('loading');
  readonly stripError = signal('');
  readonly apps = signal<TourApp[]>([]);
  readonly selectedId = signal<number | null>(null);
  readonly phase = signal<Phase>('strip');
  readonly errorMsg = signal('');
  readonly tour = signal<Tour | null>(null);
  readonly receipt = signal<Receipt | null>(null);
  readonly source = signal<Source | null>(null);
  readonly trace = signal<TraceStep[]>([]);
  readonly streaming = signal(false);
  readonly model = signal('');
  readonly activePin = signal<number | null>(null);

  readonly selected = computed(() => this.apps().find((a) => a.appId === this.selectedId()) ?? null);
  /** Chips open a reviewed tour, never a 'Watch it live' dead end: the
   *  stage's own picks that have one, topped up in store order with other
   *  apps that do, up to as many chips as the stage asked for. */
  readonly visibleStarters = computed(() => {
    const reviewed = this.apps().filter((a) => a.hasSnapshot);
    const ids = new Set(reviewed.map((a) => a.appId));
    const chips = this.starters().filter((s) => ids.has(s.appId));
    for (const a of reviewed) {
      if (chips.length >= this.starters().length) break;
      if (!chips.some((s) => s.appId === a.appId)) chips.push({ label: `Tour ${a.name}`, appId: a.appId });
    }
    return chips;
  });
  /** The tour's own shots once drawn (its boxes were measured on exactly
   *  those), else the strip's so the frames show up immediately. */
  readonly shots = computed(() => this.tour()?.shots.map((s) => s.url) ?? this.selected()?.shots ?? []);
  /** A tall phone frame, or a 3:4 portrait one for an iPad-only app. */
  readonly device = computed(() => frameDevice(this.tour(), this.selected()));
  readonly ipad = computed(() => this.device() === 'ipad');
  readonly frame = computed(() => FRAME_SIZE[this.device()]);
  readonly ipadFrame = IPAD_FRAME;
  readonly pins = computed(() => toPins(this.tour()));
  readonly pinsByShot = computed(() => this.shots().map((_, i) => this.pins().filter((p) => p.shot === i)));
  readonly active = computed(() => this.pins().find((p) => p.n === this.activePin()) ?? null);

  /** 'grounded X/Y callouts · Z dropped (reasons)', Y = kept + dropped. */
  readonly groundingLine = computed(() => {
    const t = this.tour();
    if (!t) return '';
    const kept = this.pins().length;
    const dropped = Number(t.dropped?.count) || 0;
    const reasons = Object.entries(t.dropped?.reasons ?? {})
      .filter(([, n]) => n > 0)
      .map(([why, n]) => `${n} ${why.replace(/_/g, ' ')}`)
      .join(', ');
    return `grounded ${kept}/${kept + dropped} callouts · ${dropped} dropped${reasons ? ` (${reasons})` : ''}`;
  });

  readonly sourceLine = computed(() => {
    const src = this.source();
    if (!src) return '';
    const r = this.receipt();
    const parts = [SOURCE_LABEL[src] ?? src];
    if (src === 'live' && r) {
      if (Number.isFinite(r.ms)) parts.push(`${(r.ms / 1000).toFixed(1)} s`);
      if (Number.isFinite(r.promptTokenCount)) parts.push(`${r.promptTokenCount.toLocaleString('en-US')} prompt tokens`);
      if (r.attempts > 1) parts.push(`${r.attempts} attempts`);
    }
    const from = r?.carriedFrom?.version;
    if (src === 'snapshot' && from) parts.push(`carried from v${from}, same screenshots`);
    // The validator checks quotes and boxes; only a review catches a pin on
    // the wrong element (John's removed 14 of the first 111 that passed it).
    if (src !== 'snapshot') parts.push('not reviewed');
    return parts.join(' · ');
  });

  private ac: AbortController | null = null;
  private stripAc = new AbortController();

  constructor() {
    inject(DestroyRef).onDestroy(() => {
      // Leaving the tab closes the stream, and the server stops the model call.
      this.ac?.abort();
      this.stripAc.abort();
    });
  }

  ngOnInit(): void {
    if (stripCache) {
      this.apps.set(stripCache);
      this.stripStatus.set('ready');
      this.openInitial();
    } else {
      this.retryStrip();
    }
  }

  retryStrip(): void {
    void this.loadStrip().then((ok) => ok && this.openInitial());
  }

  private openInitial(): void {
    const id = this.initialAppId();
    if (id !== null) this.select(id);
  }

  /** GET /api/tour. On a refetch (409) a failure keeps the icons already shown. */
  async loadStrip(): Promise<boolean> {
    if (!this.apps().length) this.stripStatus.set('loading');
    try {
      const res = await fetch('/api/tour', { signal: this.stripAc.signal });
      const data = await readJson(res);
      if (!res.ok) throw new Error(data?.error ?? `HTTP ${res.status}`);
      if (!Array.isArray(data?.apps)) throw new Error(UNAVAILABLE);
      const apps = (data.apps as unknown[]).filter(isApp);
      if (!apps.length) throw new Error(UNAVAILABLE);
      stripCache = apps;
      this.apps.set(apps);
      this.stripStatus.set('ready');
      return true;
    } catch (err) {
      if (this.stripAc.signal.aborted) return false;
      console.warn('tour strip failed:', err);
      if (!this.apps().length) {
        this.stripError.set(message(err));
        this.stripStatus.set('error');
      }
      return false;
    }
  }

  select(appId: number): void {
    const app = this.apps().find((a) => a.appId === appId);
    if (!app) return;
    // Re-tapping the open app is a no-op, except to retry after an error.
    if (appId === this.selectedId() && this.phase() !== 'error') return;
    this.selectedId.set(appId);
    this.appChange.emit(appId);
    void this.lookup(app);
    // A share link or starter chip can pick an icon off the end of the strip.
    setTimeout(() => this.host.nativeElement.querySelector('.app.on')?.scrollIntoView({ block: 'nearest', inline: 'nearest' }));
  }

  /** A starter chip. The chips go away with the intro, which would drop
   *  focus to <body> (the next Tab then landed mid-strip): land on the open
   *  app's heading instead, the same as the chat's starters. */
  start(appId: number): void {
    this.select(appId);
    setTimeout(() => this.host.nativeElement.querySelector<HTMLElement>('.bar h2')?.focus());
  }

  retry(): void {
    const app = this.selected();
    if (app) void this.lookup(app);
  }

  /** GET /api/tour?app=&key= — snapshot or cache, never a model call. */
  private async lookup(app: TourApp, refetched = false): Promise<void> {
    const ac = this.restart();
    try {
      const url = `/api/tour?app=${app.appId}&key=${encodeURIComponent(app.tourKey)}`;
      const res = await fetch(url, { signal: ac.signal });
      const data = await readJson(res);
      if (ac.signal.aborted) return;
      if (res.ok && isTour(data?.tour)) {
        const source: Source = data.source ?? 'snapshot';
        // The server can carry a reviewed tour over a release the strip
        // didn't count, so drop this icon's live mark once one arrives.
        if (source === 'snapshot' && !app.hasSnapshot) this.markReviewed(app.appId);
        this.show({ tour: data.tour, receipt: data.receipt ?? null, source });
        return;
      }
      if (res.status === 404 && data?.needsLive) {
        // No reviewed tour for this listing yet. Live stays opt-in: a POST
        // takes one of the visitor's 8 a minute and the instance's 20 an hour
        // even if they tap away, and auto-starting one let a visitor browsing
        // the strip spend 8 slots in a minute. So a tap, starter chip or share
        // link only shows the frames and offers 'Watch it live'.
        this.phase.set('offer');
        return;
      }
      if (res.status === 409 && !refetched) {
        // The listing moved on (new version or screenshots) since the strip
        // loaded. Refresh it once. The strip is CDN-cached (10 min, plus an
        // hour stale), so it can still carry the old key; the 409 names the
        // current one, and a tour brings its own shots.
        await this.loadStrip();
        if (ac.signal.aborted) return;
        const fresh = this.apps().find((a) => a.appId === app.appId) ?? app;
        const key = fresh.tourKey !== app.tourKey ? fresh.tourKey : String(data?.tourKey ?? '');
        if (key && key !== app.tourKey) {
          await this.lookup({ ...fresh, tourKey: key }, true);
          return;
        }
      }
      if (res.status === 409) throw new Error('This app’s App Store listing just changed — try again in a minute.');
      if (res.ok || !data) throw new Error(UNAVAILABLE);
      throw new Error(data.error ?? `HTTP ${res.status}`);
    } catch (err) {
      if (!ac.signal.aborted) this.fail(err, null);
    }
  }

  private markReviewed(appId: number): void {
    this.apps.update((apps) => apps.map((a) => (a.appId === appId ? { ...a, hasSnapshot: true } : a)));
    stripCache = this.apps();
  }

  /** 'Watch it live', the only way this page POSTs: a fresh generation even
   *  when a snapshot is showing. */
  watchLive(): void {
    const app = this.selected();
    if (!app || this.streaming()) return;
    const t = this.tour();
    const back: Before = t
      ? { tour: t, receipt: this.receipt(), source: this.source() }
      : this.phase() === 'offer' ? 'offer' : null;
    // fresh only replaces a tour on screen. With none, the server may still
    // answer from a tour another visitor's live run cached since the GET,
    // with no model call.
    void this.stream(app, t !== null, this.restart(), back);
  }

  /** POST /api/tour, read as NDJSON: the trace fills in as each tool runs. */
  private async stream(app: TourApp, fresh: boolean, ac: AbortController, prev: Before): Promise<void> {
    this.streaming.set(true);
    let drew = false;
    try {
      const res = await fetch('/api/tour', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(fresh ? { appId: app.appId, fresh: true } : { appId: app.appId }),
        signal: ac.signal,
      });
      if (!res.ok) {
        // Guard rejections (429, 503, 400) are JSON; platform errors aren't.
        const data = await readJson(res);
        throw new Error(data?.error ?? `HTTP ${res.status}`);
      }
      if (!res.body || !(res.headers.get('content-type') ?? '').includes('ndjson')) throw new Error(UNAVAILABLE);
      for await (const event of readEvents(res.body)) {
        if (ac.signal.aborted) return;
        switch (event.type) {
          case 'tool-start':
            this.trace.update((t) => [...t, { tool: event.tool, args: event.args ?? {}, summary: '', running: true }]);
            break;
          case 'tool-end':
            this.trace.update((t) => {
              const copy = [...t];
              for (let i = copy.length - 1; i >= 0; i--) {
                if (copy[i].running && copy[i].tool === event.tool) {
                  copy[i] = { ...copy[i], summary: event.summary, running: false };
                  break;
                }
              }
              return copy;
            });
            break;
          case 'tour':
            if (!isTour(event.tour)) throw new Error(UNAVAILABLE);
            if (event.source === 'snapshot' && !app.hasSnapshot) this.markReviewed(app.appId);
            this.show({ tour: event.tour, receipt: event.receipt ?? null, source: event.source ?? 'live' });
            drew = true;
            break;
          case 'done':
            if (event.model) this.model.set(event.model);
            break;
          case 'error':
            throw new Error(event.error);
        }
      }
      if (!drew && !ac.signal.aborted) throw new Error('The connection dropped mid-tour — try again.');
    } catch (err) {
      if (!ac.signal.aborted && !drew) this.fail(err, prev);
    } finally {
      if (this.ac === ac) {
        this.streaming.set(false);
        // A step still spinning after the stream ended never finished.
        this.trace.update((t) => t.map((s) => (s.running ? { ...s, running: false, summary: 'stopped' } : s)));
      }
    }
  }

  /** Abort whatever the last app was doing and clear the stage for the next. */
  private restart(): AbortController {
    this.ac?.abort();
    const ac = (this.ac = new AbortController());
    this.streaming.set(false);
    this.tour.set(null);
    this.receipt.set(null);
    this.source.set(null);
    this.trace.set([]);
    this.errorMsg.set('');
    this.activePin.set(null);
    this.phase.set('loading');
    return ac;
  }

  private show(s: Shown): void {
    this.tour.set(s.tour);
    this.receipt.set(s.receipt);
    this.source.set(s.source);
    if (s.receipt?.model) this.model.set(s.receipt.model);
    this.phase.set('tour');
    // The side panel (>=900px) has room, so the tour opens on its first
    // callout and Prev/Next walk it, without taking focus. Phones wait for a
    // tap: the bottom sheet would cover the screenshots.
    if (this.pins().length && globalThis.matchMedia?.('(min-width: 900px)').matches) this.activePin.set(1);
  }

  private fail(err: unknown, prev: Before): void {
    console.warn('screenshot tour failed:', err);
    const msg = message(err);
    if (prev === 'offer') {
      // Still no tour: keep the frames up, with 'Watch it live' to try again.
      this.errorMsg.set(msg);
      this.phase.set('offer');
    } else if (prev) {
      this.show(prev);
      this.errorMsg.set(`${msg} Still showing the ${prev.source === 'snapshot' ? 'reviewed snapshot' : 'earlier tour'}.`);
    } else {
      this.errorMsg.set(msg);
      this.phase.set('error');
    }
  }

  openPin(n: number): void {
    this.activePin.set(n);
    // After render: move focus into the panel for Escape/Tab, then bring the
    // pin into view (its scroll-margin keeps it above the mobile sheet).
    // Focus first, so it can't cut the smooth scroll short.
    setTimeout(() => {
      this.host.nativeElement.querySelector<HTMLElement>('.detail .close')?.focus({ preventScroll: true });
      this.reveal(n);
    });
  }

  closePin(): void {
    const n = this.activePin();
    if (n === null) return;
    this.activePin.set(null);
    // Back to the pin it came from, so keyboard users keep their place.
    this.pinEl(n)?.focus({ preventScroll: true });
  }

  /** Prev/next wrap around rather than disable, so focus never lands on a
   *  button that just switched off. */
  stepPin(delta: number): void {
    const n = this.activePin();
    const count = this.pins().length;
    if (n === null || !count) return;
    const next = ((n - 1 + delta + count) % count) + 1;
    this.activePin.set(next);
    setTimeout(() => this.reveal(next));
  }

  private reveal(n: number): void {
    // Phones: the fixed sheet grows with its quote (a 330-char one was 310px
    // of a 740px screen and hid the lowest pins). Its height plus a 12px gap,
    // as --sheet, pads the stage and lifts the pin, so it has to be set
    // before the scroll. Desktop never reads it.
    const host = this.host.nativeElement;
    const sheet = host.querySelector<HTMLElement>('.detail');
    if (sheet) host.style.setProperty('--sheet', `${sheet.offsetHeight + 12}px`);
    this.pinEl(n)?.scrollIntoView({ block: 'nearest', inline: 'center', behavior: 'smooth' });
  }

  private pinEl(n: number): HTMLElement | null {
    return this.host.nativeElement.querySelector<HTMLElement>(`.pin[data-pin="${n}"]`);
  }

  icon(artwork: string): string {
    return iconUrl(artwork);
  }

  argsPreview(args: Record<string, unknown>): string {
    const entries = Object.entries(args ?? {});
    if (!entries.length) return '';
    return entries.map(([k, v]) => `${k}: ${typeof v === 'object' ? JSON.stringify(v) : v}`).join(', ');
  }
}

/** fetch rejects with a TypeError when the network is down. */
function message(err: unknown): string {
  if (err instanceof TypeError) return 'Could not reach the server — check your connection.';
  return err instanceof Error && err.message ? err.message : 'Something went wrong — try again.';
}
