import { Component, ElementRef, ViewChild, computed, effect, inject, input, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { AgentService, ChatMessage } from '../../services/agent.service';
import { linkSegments } from './links';
import type { Segment } from './links';

const LOCAL_HOST = /^(localhost|127\.0\.0\.1|\[::1\])$/;

function reducedMotion(): boolean {
  return globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
}

/** One lab stage's chat: a thin, reusable shell over AgentService. Each
 *  agentId keeps its own conversation in the service, so switching tabs
 *  doesn't lose anything. */
@Component({
  selector: 'app-agent-chat',
  imports: [FormsModule],
  templateUrl: './agent-chat.html',
  styleUrl: './agent-chat.scss',
})
export class AgentChat {
  readonly agentId = input.required<string>();
  readonly heading = input('');
  readonly description = input('');
  readonly starters = input<string[]>([]);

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

  private readonly segmentCache = new WeakMap<ChatMessage, Segment[]>();
  private followId = '';
  private watched: { id: string; pending: boolean } | null = null;

  constructor() {
    this.agent.checkHealth();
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
      const nearBottom = !el || el.scrollHeight - el.scrollTop - el.clientHeight < 120;
      if (!switched && !nearBottom) return;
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
        const text = last.error ? last.text : `Answer: ${last.text}`;
        this.announcement.update((a) => ({ n: (a?.n ?? 0) + 1, text }));
      }
    });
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

  argsPreview(args: Record<string, unknown>): string {
    const entries = Object.entries(args ?? {});
    if (!entries.length) return '';
    return entries.map(([k, v]) => `${k}: ${v}`).join(', ');
  }

  private focusThread(): void {
    this.thread?.nativeElement.focus({ preventScroll: true });
  }
}
