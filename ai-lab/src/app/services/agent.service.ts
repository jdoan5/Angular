import { Injectable, WritableSignal, signal } from '@angular/core';
import { tokenForNewRound } from './game-round';

/** What a tool call stood on, sent with its tool-end event: the receipts
 *  under an answer. Built server-side from the tool's own result, so it is
 *  data, never model text. A feed source carries counts only (no review
 *  text, titles or author names), and a reveal comes only once a Guess My
 *  App round is over. */
export type Source =
  | { kind: 'app'; appId: number | null; name: string; version: string | null; rating: number | null; ratingCount: number; url: string | null }
  | { kind: 'catalog'; count: number }
  | { kind: 'radar'; as_of: string; age_days: number; stale: boolean; fetch_error?: true }
  | {
      kind: 'feed';
      /** Null when get_app_reviews ran without the app's name in hand. */
      app: string | null;
      appId?: number | null;
      sort?: string;
      page?: number;
      max_rating?: number;
      count: number;
      byStars: Record<string, number>;
      versions?: [string, string];
      dates?: [string, string];
    }
  | { kind: 'reveal'; appId: number | null; name: string; url: string | null; questionsUsed: number | null; outcome: 'guessed' | 'gave_up' };

export interface ToolTraceStep {
  tool: string;
  args: Record<string, unknown>;
  summary: string;
  running?: boolean;
  sources?: Source[];
}

/** GET /api/agent?radar=1: when the Review Radar snapshot was exported. */
export interface RadarStatus {
  as_of: string;
  age_days: number;
  stale: boolean;
}

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

function radarStatus(v: unknown): RadarStatus | null {
  const r = v as Partial<RadarStatus> | null;
  return r && typeof r.as_of === 'string' && ISO_DAY.test(r.as_of)
    && Number.isInteger(r.age_days) && r.age_days! >= 0 && typeof r.stale === 'boolean'
    ? { as_of: r.as_of, age_days: r.age_days!, stale: r.stale }
    : null;
}

export interface ChatMessage {
  role: 'user' | 'model';
  text: string;
  trace?: ToolTraceStep[];
  pending?: boolean;
  error?: boolean;
}

/** Chat state for one agent (each lab stage keeps its own conversation —
 *  including a half-typed draft, so switching tabs never leaks or loses it). */
export interface AgentChatState {
  messages: WritableSignal<ChatMessage[]>;
  busy: WritableSignal<boolean>;
  model: WritableSignal<string>;
  draft: WritableSignal<string>;
  /** Guess My App only: the sealed round, opaque to the browser. We hold it
   *  and echo it back so the server can resume the same secret app; we cannot
   *  read it, and the server deals a new round once a finished one comes back. */
  gameToken: WritableSignal<string>;
  /** The last 'game' event sealed the round as over (a correct guess or
   *  give_up). New round keeps such a token; see tokenForNewRound. */
  gameOver: WritableSignal<boolean>;
  gameRemaining: WritableSignal<number | null>;
}

type StreamEvent =
  | { type: 'delta'; text: string }
  | { type: 'draft-discard' }
  | { type: 'tool-start'; tool: string; args: Record<string, unknown> }
  | { type: 'tool-end'; tool: string; summary: string; sources?: Source[] }
  | { type: 'done'; model: string }
  | { type: 'game'; token: string; asked: number; remaining: number; over: boolean }
  | { type: 'error'; error: string };

/** The visitor-facing reason a request failed. JSON error bodies come from
 *  our own API and are written for visitors; anything else is a platform
 *  page (a Vercel timeout, say), so it gets a plain sentence, not "HTTP 504". */
function failureText(status: number, body: string): string {
  try {
    const parsed = JSON.parse(body);
    if (typeof parsed?.error === 'string' && parsed.error) return parsed.error;
  } catch { /* not ours */ }
  if (status === 429) return 'Too many requests — try again in a minute.';
  return `The lab couldn't finish that answer (HTTP ${status}).`;
}

/** Talks to the server-side agents (POST /api/agent, NDJSON streaming). The
 *  Gemini key never reaches the browser — this service only ever sees events. */
@Injectable({ providedIn: 'root' })
export class AgentService {
  /** GET /api/agent: 'no-key' means the server answered without credentials,
   *  'down' that it didn't answer at all. null until the first check. */
  readonly health = signal<'ok' | 'no-key' | 'down' | null>(null);
  readonly checking = signal(false);
  /** The Review Radar snapshot's date and age; null until loadRadar() lands. */
  readonly radar = signal<RadarStatus | null>(null);
  private readonly states = new Map<string, AgentChatState>();
  private radarLoad: Promise<void> | null = null;

  state(agentId: string): AgentChatState {
    let s = this.states.get(agentId);
    if (!s) {
      s = {
        messages: signal<ChatMessage[]>([]),
        busy: signal(false),
        model: signal(''),
        draft: signal(''),
        gameToken: signal(''),
        gameOver: signal(false),
        gameRemaining: signal<number | null>(null),
      };
      this.states.set(agentId, s);
    }
    return s;
  }

  async checkHealth(): Promise<void> {
    if (this.checking()) return;
    this.checking.set(true);
    try {
      const res = await fetch('/api/agent');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      this.health.set(data?.hasKey ? 'ok' : 'no-key');
    } catch {
      this.health.set('down');
    } finally {
      this.checking.set(false);
    }
  }

  /** The Analyst's data date, before the visitor spends a question on it.
   *  Once per page: a key-free GET, edge-cached. A failure (or a backend
   *  without ?radar=1) just leaves the chip off; the next visit to the stage
   *  tries again. */
  loadRadar(): void {
    this.radarLoad ??= (async () => {
      try {
        const res = await fetch('/api/agent?radar=1');
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const status = radarStatus(await res.json());
        if (!status) throw new Error('not a radar status');
        this.radar.set(status);
      } catch {
        this.radarLoad = null;
      }
    })();
  }

  /** Guess My App's "New round": a clean thread, and the next question deals
   *  a fresh app. The finished round's token goes back with it, so the server
   *  never deals the app just revealed (tokenForNewRound says when not). */
  newRound(agentId: string): void {
    const s = this.state(agentId);
    if (s.busy()) return;
    s.messages.set([]);
    s.gameToken.set(tokenForNewRound(s.gameToken(), s.gameOver()));
    s.gameRemaining.set(null);
  }

  /** Re-ask the question whose answer just failed. The failed pair leaves
   *  the thread first, so the retry reads as one exchange, not two. */
  retry(agentId: string): void {
    const s = this.state(agentId);
    const msgs = s.messages();
    const answer = msgs.at(-1);
    const question = msgs.at(-2);
    if (s.busy() || answer?.role !== 'model' || !answer.error || question?.role !== 'user') return;
    s.messages.set(msgs.slice(0, -2));
    void this.send(agentId, question.text);
  }

  async send(agentId: string, message: string): Promise<void> {
    const s = this.state(agentId);
    const text = message.trim();
    if (!text || s.busy()) return;

    const history = this.buildHistory(s);

    s.messages.update((m) => [
      ...m,
      { role: 'user', text },
      { role: 'model', text: '', trace: [], pending: true },
    ]);
    s.busy.set(true);

    try {
      const res = await fetch('/api/agent', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          agent: agentId,
          message: text,
          history,
          ...(s.gameToken() ? { gameToken: s.gameToken() } : {}),
        }),
      });
      if (!res.ok) {
        // Platform errors (e.g. Vercel timeouts) return non-JSON bodies — read
        // as text and only parse opportunistically.
        throw new Error(failureText(res.status, await res.text()));
      }
      if (!res.body) throw new Error('Streaming not supported by this browser.');

      let sawDone = false;
      for await (const event of this.readEvents(res.body)) {
        switch (event.type) {
          case 'delta':
            this.updatePending(s, (p) => ({ ...p, text: p.text + event.text }));
            break;
          case 'draft-discard':
            this.updatePending(s, (p) => ({ ...p, text: '' }));
            break;
          case 'tool-start':
            this.updatePending(s, (p) => ({
              ...p,
              trace: [...(p.trace ?? []), { tool: event.tool, args: event.args, summary: '', running: true }],
            }));
            break;
          case 'tool-end':
            this.updatePending(s, (p) => {
              const trace = [...(p.trace ?? [])];
              // Kept on the step, shown only once the answer is complete.
              const sources = Array.isArray(event.sources) && event.sources.length ? { sources: event.sources } : {};
              for (let i = trace.length - 1; i >= 0; i--) {
                if (trace[i].running && trace[i].tool === event.tool) {
                  trace[i] = { ...trace[i], summary: event.summary, running: false, ...sources };
                  break;
                }
              }
              return { ...p, trace };
            });
            break;
          case 'game':
            // Carry the round forward. A finished round is kept as-is: the
            // server sees over:true and deals a fresh app on the next message.
            s.gameToken.set(event.token);
            s.gameOver.set(event.over === true);
            s.gameRemaining.set(event.over ? null : event.remaining);
            break;
          case 'done':
            s.model.set(event.model);
            sawDone = true;
            break;
          case 'error':
            throw new Error(event.error);
        }
      }
      if (!sawDone) throw new Error('The connection dropped mid-answer.');

      // Finalize: pending → completed (or a friendly error if nothing arrived).
      this.updatePending(s, (p) =>
        p.text.trim()
          ? { ...p, pending: false }
          : { ...p, pending: false, error: true, text: 'The agent did not produce an answer — try rephrasing.' }
      );
    } catch (err) {
      // fetch rejects with a TypeError when the network is down.
      const reason =
        err instanceof TypeError
          ? 'Could not reach the lab — check your connection.'
          : err instanceof Error ? err.message : String(err);
      this.markLastUserErrored(s);
      this.updatePending(s, (p) => ({
        ...p,
        pending: false,
        error: true,
        text: `Something went wrong: ${reason}`,
      }));
    } finally {
      s.busy.set(false);
    }
  }

  /** Parse an NDJSON byte stream into events. */
  private async *readEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<StreamEvent> {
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
          let event: StreamEvent | null = null;
          try {
            event = JSON.parse(line) as StreamEvent;
          } catch { /* corrupt line — skip; sawDone catches a broken stream */ }
          if (event) yield event;
        }
      }
      const rest = buffer.trim();
      if (rest) {
        try {
          yield JSON.parse(rest) as StreamEvent;
        } catch { /* truncated tail — sawDone reports the drop */ }
      }
    } finally {
      reader.releaseLock();
    }
  }

  /** History = complete successful user→model pairs only. Failed or empty
   *  turns are dropped so we never replay dangling questions or empty model
   *  parts (which Gemini rejects). */
  private buildHistory(s: AgentChatState): { role: 'user' | 'model'; text: string }[] {
    const msgs = s.messages();
    const pairs: { role: 'user' | 'model'; text: string }[] = [];
    for (let i = 0; i + 1 < msgs.length; i++) {
      const user = msgs[i];
      const model = msgs[i + 1];
      const userOk = user.role === 'user' && !user.pending && !user.error && user.text.trim();
      const modelOk = model.role === 'model' && !model.pending && !model.error && model.text.trim();
      if (userOk && modelOk) {
        pairs.push({ role: 'user', text: user.text }, { role: 'model', text: model.text });
        i++; // consume the pair
      }
    }
    return pairs;
  }

  private updatePending(s: AgentChatState, fn: (p: ChatMessage) => ChatMessage): void {
    s.messages.update((m) => m.map((x) => (x.pending ? fn(x) : x)));
  }

  /** On failure, flag the question too, so the broken pair is excluded from
   *  future history rather than replayed as a dangling user turn. */
  private markLastUserErrored(s: AgentChatState): void {
    s.messages.update((m) => {
      const copy = [...m];
      for (let i = copy.length - 1; i >= 0; i--) {
        if (copy[i].role === 'user') {
          copy[i] = { ...copy[i], error: true };
          break;
        }
      }
      return copy;
    });
  }
}
