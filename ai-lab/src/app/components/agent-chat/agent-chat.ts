import { AfterViewInit, Component, ElementRef, ViewChild, computed, effect, inject, input, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { AgentService, ChatMessage } from '../../services/agent.service';
import { linkHref, linkSegments } from './links';
import type { Segment } from './links';
import { AnswerReceipts } from './receipts';
import { radarChip, receiptsOf, receiptsSpoken, spokenText } from './sources';
import type { Receipts } from './sources';

const LOCAL_HOST = /^(localhost|127\.0\.0\.1|\[::1\])$/;

function reducedMotion(): boolean {
  return globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
}

/** One lab stage's chat: a thin, reusable shell over AgentService. Each
 *  agentId keeps its own conversation in the service, so switching tabs
 *  doesn't lose anything. */
@Component({
  selector: 'app-agent-chat',
  imports: [FormsModule, AnswerReceipts],
  templateUrl: './agent-chat.html',
  styleUrl: './agent-chat.scss',
})
export class AgentChat implements AfterViewInit {
  readonly agentId = input.required<string>();
  readonly heading = input('');
  readonly description = input('');
  readonly starters = input<string[]>([]);
  /** The App Review Analyst: show the Review Radar snapshot's date in the
   *  empty state, before a question is spent on data that may be weeks old. */
  readonly radarDate = input(false);

  readonly agent = inject(AgentService);

  /** Setup instructions (.env.local, API keys) are for John's own machine;
   *  the public site only ever says the agents can't be reached. */
  readonly isLocal = LOCAL_HOST.test(globalThis.location?.hostname ?? '');

  @ViewChild('thread') thread?: ElementRef<HTMLElement>;

  get state() {
    return this.agent.state(this.agentId());
  }

  /** Questions left in the current Guess My App round, straight from the
   *  server's sealed state; null for every other agent and between rounds. */
  readonly questionsLeft = computed(() => this.agent.state(this.agentId()).gameRemaining());

  /** What the one polite live region says: each finished answer (or error),
   *  once. The thread itself is not live, or a screen reader would read
   *  every streamed chunk. n re-creates the node, so the same error twice
   *  in a row is still spoken twice. */
  private readonly announcement = signal<{ n: number; text: string } | null>(null);
  readonly spoken = computed(() => {
    const a = this.announcement();
    return a ? [a] : [];
  });

  readonly radarChip = computed(() => (this.radarDate() ? radarChip(this.agent.radar()) : null));

  private readonly segmentCache = new WeakMap<ChatMessage, Segment[]>();
  private readonly receiptsCache = new WeakMap<ChatMessage, Receipts | null>();
  private followId = '';
  private watched: { id: string; pending: boolean } | null = null;
  /** Whether the thread is following the newest message: set by the follow
   *  effect when it scrolls (or holds back), then by the visitor's own
   *  scrolling. Read when deferred receipts land after that scroll. */
  private pinned = false;

  constructor() {
    this.agent.checkHealth();
    effect(() => {
      if (this.radarDate()) this.agent.loadRadar();
    });
    // Follow new messages, but never yank the user back down if they've
    // scrolled up to re-read something. An empty stage starts at the top:
    // scrolling it to the bottom hid the heading on short phones.
    effect(() => {
      const id = this.agentId();
      const count = this.agent.state(id).messages().length;
      const switched = id !== this.followId;
      this.followId = id;
      const el = this.thread?.nativeElement;
      if (!count) {
        if (switched && el) el.scrollTop = 0;
        return;
      }
      this.pinned = switched || !el || this.nearBottom(el);
      if (!this.pinned) return;
      const behavior = switched || reducedMotion() ? 'auto' : 'smooth';
      queueMicrotask(() =>
        this.thread?.nativeElement.scrollTo({ top: this.thread.nativeElement.scrollHeight, behavior })
      );
    });
    // Announce an answer when it stops streaming, on this stage only.
    effect(() => {
      const id = this.agentId();
      const last = this.agent.state(id).messages().at(-1);
      const pending = !!last?.pending;
      const was = this.watched;
      this.watched = { id, pending };
      if (was?.id !== id) {
        this.announcement.set(null);
      } else if (was.pending && !pending && last?.role === 'model') {
        // The receipts are told once, here, not as they render.
        const text = spokenText(last.error ? last.text : `Answer: ${last.text}`, receiptsSpoken(this.receipts(last)));
        this.announcement.update((a) => ({ n: (a?.n ?? 0) + 1, text }));
      }
    });
  }

  // A plain listener, outside change detection: it only updates pinned.
  // Moving down (a smooth follow still under way) or resting near the end
  // keeps following; scrolling up to re-read stops it. Not afterNextRender:
  // it pulls about 3 kB into the first load.
  ngAfterViewInit(): void {
    const el = this.thread?.nativeElement;
    let top = 0;
    el?.addEventListener('scroll', () => {
      this.pinned = el.scrollTop > top || this.nearBottom(el);
      top = el.scrollTop;
    }, { passive: true });
  }

  send(text?: string): void {
    const fromDraft = text === undefined;
    const state = this.state;
    const message = (text ?? state.draft()).trim();
    if (!message) return;
    if (fromDraft) state.draft.set('');   // a starter click must not wipe a typed draft
    this.agent.send(this.agentId(), message);
    // The starter goes away with the empty state; without this, focus would
    // drop to <body>. Not the composer: on a phone that pops the keyboard
    // over the answer.
    if (!fromDraft) this.focusThread();
  }

  /** Re-ask the question whose answer failed (its Retry button goes away). */
  retry(): void {
    this.agent.retry(this.agentId());
    this.focusThread();
  }

  /** Guess My App: a clean slate after a round ends. Focus goes to the
   *  thread, since the button that had it is gone with the old round. */
  newRound(): void {
    this.agent.newRound(this.agentId());
    const el = this.thread?.nativeElement;
    if (el) el.scrollTop = 0;
    this.focusThread();
    this.announcement.update((a) => ({ n: (a?.n ?? 0) + 1, text: 'New round. Ask your first yes or no question.' }));
  }

  /** Deferred receipts render after the follow effect's scroll, so a reveal
   *  card or Sources summary would sit below the fold. Scroll on to them,
   *  unless the visitor has scrolled up to read something. */
  receiptsRendered(): void {
    const el = this.thread?.nativeElement;
    if (!el || !this.pinned) return;
    el.scrollTo({ top: el.scrollHeight, behavior: reducedMotion() ? 'auto' : 'smooth' });
  }

  /** Answers are split into text and allowlisted links once they finish;
   *  while streaming, a half-written URL would be a link to the wrong page. */
  segments(m: ChatMessage): Segment[] {
    if (m.role !== 'model' || m.pending || m.error) return [{ text: m.text }];
    let segs = this.segmentCache.get(m);
    if (!segs) {
      segs = linkSegments(m.text);
      this.segmentCache.set(m, segs);
    }
    return segs;
  }

  /** The receipts under a finished answer, from its trace's sources. Never
   *  while it streams. A failed answer keeps only a reveal: the round is over
   *  even if the host's reply broke, but its sources back no answer. */
  receipts(m: ChatMessage): Receipts | null {
    if (m.role !== 'model' || m.pending) return null;
    if (this.receiptsCache.has(m)) return this.receiptsCache.get(m)!;
    let r = receiptsOf(m.trace, linkHref);
    if (r && m.error) r = r.reveal ? { lines: [], reveal: r.reveal } : null;
    this.receiptsCache.set(m, r);
    return r;
  }

  argsPreview(args: Record<string, unknown>): string {
    const entries = Object.entries(args ?? {});
    if (!entries.length) return '';
    return entries.map(([k, v]) => `${k}: ${v}`).join(', ');
  }

  private nearBottom(el: HTMLElement): boolean {
    return el.scrollHeight - el.scrollTop - el.clientHeight < 120;
  }

  private focusThread(): void {
    this.thread?.nativeElement.focus({ preventScroll: true });
  }
}
