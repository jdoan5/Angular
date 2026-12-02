import { Component, ElementRef, Injectable, OnInit, computed, inject, signal } from '@angular/core';
import { trapList } from './trap-api';
import type { TrapCard, TrapList } from './trap-api';

interface Receipt {
  model: string;
  modelVersion: string | null;
  ms: number;
  thinkingLevel: string | null;
}

/** GET /api/trap?id=: the answer, and both recorded halves of the trap. */
interface Reveal {
  id: string;
  title: string;
  /** Index into this trap's listed choices. */
  answer: number;
  explanation: string;
  prediction: { stdout: string; why: string; matches: boolean; receipt: Receipt };
  run: { stdout: string; outcome: string; python: string | null; receipt: Receipt };
  beliefs: { belief: string; believed: string }[];
  /** Capture attempts this trap took, failed and replaced ones included;
   *  only the last one's prediction is shown. */
  attempts?: number;
}

interface Played {
  id: string;
  title: string;
  you: boolean;
  gemini: boolean;
}

type Phase = 'loading' | 'play' | 'done' | 'error';

/** Traps per round: short enough to finish, and 12 traps make two fresh rounds. */
const ROUND = 5;
const STDERR_URL = 'https://apps.apple.com/us/app/stderr/id6812832108';

/** Output as the server compares it: CRLF folded, trailing newlines dropped. */
const normOut = (s: string) => s.replace(/\r\n?/g, '\n').replace(/\n+$/, '');

function shuffled<T>(items: T[]): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

const isReveal = (r: any, t: TrapCard): r is Reveal =>
  r?.id === t.id &&
  typeof r.title === 'string' &&
  Number.isInteger(r.answer) &&
  r.answer >= 0 &&
  r.answer < t.choices.length &&
  typeof r.explanation === 'string' &&
  typeof r.prediction?.stdout === 'string' &&
  typeof r.prediction.why === 'string' &&
  typeof r.prediction.matches === 'boolean' &&
  typeof r.prediction.receipt?.model === 'string' &&
  typeof r.run?.stdout === 'string' &&
  typeof r.run.receipt?.model === 'string' &&
  Array.isArray(r.beliefs) &&
  (r.attempts === undefined || (Number.isInteger(r.attempts) && r.attempts >= 1));

/** One page visit's game. Opening another stage destroys the component, so
 *  the round lives here and coming back resumes the same trap and score
 *  instead of dealing again (the chat keeps its thread in AgentService, the
 *  tour its app in App). Only the deferred component injects it, so it
 *  stays out of the first load. */
@Injectable({ providedIn: 'root' })
export class TrapGame {
  readonly phase = signal<Phase>('loading');
  readonly list = signal<TrapList | null>(null);
  readonly round = signal<TrapCard[]>([]);
  readonly index = signal(0);
  readonly picked = signal<number | null>(null);
  readonly reveal = signal<Reveal | null>(null);
  readonly revealing = signal(false);
  /** The reveal request failed (the alert). */
  readonly failed = signal(false);
  /** Try again is offered; it stays through the re-check, so the button
   *  that has focus is never removed under it. */
  readonly canRetry = signal(false);
  readonly played = signal<Played[]>([]);
  /** Ids dealt this visit, so "another round" deals ones not seen yet. */
  seen = new Set<string>();
  /** Reveals never change within a deploy: fetch each once. */
  readonly reveals = new Map<string, Reveal>();
}

/** Ran and Lied: pick what a short Python program prints, then see what
 *  Gemini predicted by only reading it and what Gemini's code-execution
 *  sandbox printed when it ran it. Both were recorded once, offline, and
 *  reviewed; this stage only ever GETs and never reaches a model. */
@Component({
  selector: 'app-ran-and-lied',
  templateUrl: './ran-and-lied.html',
  styleUrl: './ran-and-lied.scss',
})
export class RanAndLied implements OnInit {
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly game = inject(TrapGame);

  readonly stderrUrl = STDERR_URL;
  readonly phase = this.game.phase;
  readonly list = this.game.list;
  readonly round = this.game.round;
  readonly index = this.game.index;
  readonly picked = this.game.picked;
  readonly reveal = this.game.reveal;
  readonly revealing = this.game.revealing;
  readonly failed = this.game.failed;
  readonly canRetry = this.game.canRetry;
  readonly played = this.game.played;

  readonly current = computed(() => this.round()[this.index()] ?? null);
  readonly youScore = computed(() => this.played().filter((p) => p.you).length);
  readonly geminiScore = computed(() => this.played().filter((p) => p.gemini).length);
  readonly last = computed(() => this.index() + 1 >= this.round().length);

  /** The choice Gemini's prediction matches, if it matches one at all. */
  readonly geminiPick = computed(() => {
    const r = this.reveal();
    const t = this.current();
    if (!r || !t) return -1;
    return t.choices.findIndex((c) => normOut(c) === normOut(r.prediction.stdout));
  });

  /** The provenance line exactly as the API sends it, with "Stderr" linked. */
  readonly provenance = computed(() => {
    const text = this.list()?.provenance ?? '';
    const at = text.lastIndexOf('Stderr');
    return at < 0
      ? { before: text, after: '', linked: false }
      : { before: text.slice(0, at), after: text.slice(at + 'Stderr'.length), linked: true };
  });

  /** ", captured on December 3, 2026" (the UTC date, as in the snapshot
   *  file), or nothing if the snapshot has no date. */
  readonly capturedClause = computed(() => {
    const at = Date.parse(this.list()?.capturedAt ?? '');
    return Number.isFinite(at)
      ? `, captured on ${new Intl.DateTimeFormat('en-US', { dateStyle: 'long', timeZone: 'UTC' }).format(at)}`
      : '';
  });

  ngOnInit(): void {
    // Back from another stage: the round on screen carries on.
    const phase = this.phase();
    if (this.list() && (phase === 'play' || phase === 'done')) return;
    void this.load();
  }

  async load(): Promise<void> {
    this.phase.set('loading');
    const list = await trapList();
    // Reopened mid-request, two loads share one request: the first deals.
    if (this.phase() !== 'loading') return;
    if (!list) {
      this.phase.set('error');
      return;
    }
    this.list.set(list);
    this.deal();
  }

  /** The error's Try again goes away with the error, so focus waits on the
   *  loading line, then lands on the trap (or the next Try again). */
  async reload(): Promise<void> {
    this.focusSoon('.loading');
    await this.load();
    this.focusSoon(this.phase() === 'play' ? '.trap-head h3' : '.reload');
  }

  pick(i: number): void {
    if (this.picked() !== null) return;
    this.picked.set(i);
    void this.loadReveal();
  }

  /** Fetch (or reuse) the current trap's reveal and score it. The pick stays
   *  locked if this fails: Try again asks for the same answer, and stays on
   *  screen (aria-disabled) while it does. */
  async loadReveal(): Promise<void> {
    const t = this.current();
    const i = this.picked();
    if (!t || i === null || this.revealing()) return;
    this.revealing.set(true);
    // Cleared, then set again on a second failure: the alert is re-created,
    // so it is announced again.
    this.failed.set(false);
    try {
      let r = this.game.reveals.get(t.id);
      if (!r) {
        const res = await fetch(`/api/trap?id=${encodeURIComponent(t.id)}`);
        const data = res.ok ? await res.json() : null;
        if (!isReveal(data, t)) throw new Error('bad reveal');
        r = data;
        this.game.reveals.set(t.id, r);
      }
      this.reveal.set(r);
      this.canRetry.set(false);
      this.played.update((p) => [...p, { id: t.id, title: r.title, you: i === r.answer, gemini: r.prediction.matches }]);
      this.focusSoon('.result');
    } catch {
      this.failed.set(true);
      this.canRetry.set(true);
      this.focusSoon('.retry');
    } finally {
      this.revealing.set(false);
    }
  }

  next(): void {
    this.reset();
    if (this.last()) {
      this.phase.set('done');
      this.focusSoon('.done h3');
    } else {
      this.index.update((i) => i + 1);
      this.focusSoon('.trap-head h3');
    }
  }

  again(): void {
    this.deal();
    this.focusSoon('.trap-head h3');
  }

  /** A round of ROUND traps in random order, ones not yet seen first. */
  private deal(): void {
    const g = this.game;
    const all = this.list()?.traps ?? [];
    const fresh = shuffled(all.filter((t) => !g.seen.has(t.id)));
    const rest = shuffled(all.filter((t) => g.seen.has(t.id)));
    const round = [...fresh, ...rest].slice(0, ROUND);
    for (const t of round) g.seen.add(t.id);
    // Every trap seen: start over, still steering away from this round.
    if (g.seen.size >= all.length) g.seen = new Set(round.map((t) => t.id));
    this.round.set(round);
    this.index.set(0);
    this.played.set([]);
    this.reset();
    this.phase.set(round.length ? 'play' : 'error');
  }

  private reset(): void {
    this.picked.set(null);
    this.reveal.set(null);
    this.failed.set(false);
    this.canRetry.set(false);
  }

  /** The receipt's sample note. A trap that needed more than one capture
   *  attempt says so rather than a bare "one sample". An earlier attempt may
   *  have failed before Gemini answered (a rate limit) or been redone, so the
   *  note claims neither; the capture log records which. */
  sampleNote(r: Reveal): string {
    const n = r.attempts ?? 1;
    if (n <= 1) return 'one sample';
    const earlier = n - 1;
    return `one sample, from capture attempt ${n} (${earlier} earlier ${earlier === 1 ? 'attempt' : 'attempts'} failed or redone, all kept in the capture log)`;
  }

  /** The belief that predicts this choice (shown with the reveal). */
  beliefFor(choice: string): string {
    return this.reveal()?.beliefs.find((b) => normOut(b.believed) === normOut(choice))?.belief ?? '';
  }

  isEmpty(out: string): boolean {
    return normOut(out) === '';
  }

  secs(ms: number): string {
    return Number.isFinite(ms) ? (ms / 1000).toFixed(1) : '?';
  }

  /** "3.11.9 (main, …) [GCC …]" → "3.11.9". */
  pythonVersion(v: string | null | undefined): string {
    return (v ?? '').split(' ')[0] || 'version not recorded';
  }

  modelName(r: Receipt): string {
    return r.modelVersion || r.model;
  }

  /** Each change replaces or locks the control that had focus: land on
   *  what the visitor needs next, after it renders. A heading also goes to
   *  the top of the stage (instantly), so on a phone the panels under the
   *  result are in view instead of below the fold. */
  private focusSoon(selector: string): void {
    setTimeout(() => {
      const el = this.host.nativeElement.querySelector<HTMLElement>(selector);
      if (!el) return;
      const heading = /^H\d$/.test(el.tagName);
      el.focus({ preventScroll: heading });
      if (heading) el.scrollIntoView({ block: 'start' });
    });
  }
}
