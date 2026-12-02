import { Injectable, WritableSignal, signal } from '@angular/core';

export interface ToolTraceStep {
  tool: string;
  args: Record<string, unknown>;
  summary: string;
  running?: boolean;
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
  gameRemaining: WritableSignal<number | null>;
}

type StreamEvent =
  | { type: 'delta'; text: string }
  | { type: 'draft-discard' }
  | { type: 'tool-start'; tool: string; args: Record<string, unknown> }
  | { type: 'tool-end'; tool: string; summary: string }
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
  private readonly states = new Map<string, AgentChatState>();

  state(agentId: string): AgentChatState {
    let s = this.states.get(agentId);
    if (!s) {
      s = {
        messages: signal<ChatMessage[]>([]),
        busy: signal(false),
        model: signal(''),
        draft: signal(''),
        gameToken: signal(''),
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
              for (let i = trace.length - 1; i >= 0; i--) {
                if (trace[i].running && trace[i].tool === event.tool) {
                  trace[i] = { ...trace[i], summary: event.summary, running: false };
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
