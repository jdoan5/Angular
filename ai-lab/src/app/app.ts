import { AfterViewInit, Component, computed, signal } from '@angular/core';
import { AgentChat } from './components/agent-chat/agent-chat';
import { MissionMaker } from './components/mission-maker/mission-maker';
import { ScreenshotTour } from './components/screenshot-tour/screenshot-tour';
import type { TourStarter } from './components/screenshot-tour/screenshot-tour';
import { RanAndLied } from './components/ran-and-lied/ran-and-lied';
// The gate lives in its own small file: anything else imported from
// ran-and-lied.ts here would pull the deferred stage into the first load.
import { trapsReady } from './components/ran-and-lied/trap-api';

/** One card in the header. A new stage is one entry in App.stages, plus one
 *  branch in app.html's <main> if it brings a new kind. */
interface LabStage {
  /** The ?stage= share-link value: keep it stable if the title changes. */
  id: string;
  title: string;
  /** The Gemini technique on show, in a few words (the card's tag). */
  technique: string;
  blurb: string;
  live: boolean;
  kind: 'chat' | 'mission' | 'tour' | 'traps';
  description: string;
  starters: string[];
  /** Chat stages on Review Radar data: show the snapshot's date and age in
   *  the empty state (GET /api/agent?radar=1). */
  radarDate?: boolean;
  /** Optional gate for a stage that must stay out of sight (no card at all,
   *  not "Launching soon") until its data is ready. Called once at startup;
   *  the card appears when it resolves true, and a ?stage= link that asked
   *  for it opens it then. A rejection keeps it hidden. */
  ready?: () => Promise<boolean>;
}

// One app per corner of the catalog: a puzzle, a kids' game, a home tool and
// a study aid. The strip hides any that drop out of the tour (Streak Rings is
// hidden server-side), so a stale id here just loses its chip.
const TOUR_STARTERS: TourStarter[] = [
  { label: 'Tour Toehold: Sudoku Explained', appId: 6801322941 },
  { label: 'Tour Cosmic Cadets', appId: 6782706983 },
  { label: 'Tour Homefolio: Home Inventory', appId: 6806631158 },
  { label: 'Tour US Citizenship Questions Prep', appId: 6778971932 },
];

/** Share links: ?stage=tour&app=6801322941 opens straight into that tour.
 *  app must be all digits; anything else is dropped here rather than sent on
 *  to the API. Read once, at startup. */
function shareLink(): { stage: string | null; app: number | null } {
  try {
    const q = new URLSearchParams(location.search);
    const raw = q.get('app') ?? '';
    const app = /^\d{1,16}$/.test(raw) && Number.isSafeInteger(Number(raw)) ? Number(raw) : null;
    return { stage: q.get('stage'), app };
  } catch {
    return { stage: null, app: null };
  }
}

@Component({
  selector: 'app-root',
  imports: [AgentChat, MissionMaker, ScreenshotTour, RanAndLied],
  templateUrl: './app.html',
  styleUrl: './app.scss',
})
export class App implements AfterViewInit {
  // The first entry is the default stage: it opens without ?stage= and
  // must never be gated.
  readonly stages: LabStage[] = [
    {
      id: 'guess',
      title: 'Guess My App',
      technique: 'hidden state',
      blurb: 'Twenty questions against my live App Store catalog',
      live: true,
      kind: 'chat',
      description:
        "I've secretly dealt one of my published iOS apps. Ask yes/no questions to narrow it down, then guess the name. The host answers from live App Store data with the app's name redacted out of it — it genuinely does not know the answer, so it cannot let it slip. Only the server can confirm your guess.",
      // Each starter must split the live catalog. "Does it cost anything?"
      // (all free) and "Was it released this year?" (all 2026, and the host
      // is never told the date) got one answer for every app and wasted a
      // counted question. Recheck against the lookup when the catalog grows.
      starters: [
        'Is it a game?',
        'Is it for kids?',
        'Is it about money?',
        'Is it an education app?',
      ],
    },
    {
      id: 'reviews',
      title: 'App Review Analyst',
      technique: 'streamed tool-calling loop',
      blurb: 'The habit-app market my Streak Rings competes in, from my own lakehouse',
      live: true,
      kind: 'chat',
      radarDate: true,
      // No "daily": the export stalls whenever the Databricks workspace
      // sleeps. The empty state and the trace show the snapshot's date.
      description:
        "John's apps are too new to have reviews worth analyzing, so this agent studies the market his Apple Watch habit tracker Streak Rings competes in. It reads the gold snapshot of Review Radar, his Databricks lakehouse of App Store reviews for five habit apps, plus their live written reviews. The tools do the math and the agent cites its sources; watch every tool call stream in live.",
      // Each starter maps to data that exists today: version drops come from
      // the gold snapshot's rating_by_version, complaints from the live feed,
      // the Finch gap from the overview's written-review vs store averages.
      // The fourth keeps the honest answer about John's own apps one tap away.
      starters: [
        "Which habit app's rating fell the most after an update?",
        'What do habit-tracker users complain about that Streak Rings could win on?',
        'Why does Finch rate higher on the App Store than in its written reviews?',
        "How are John's own apps doing on the App Store?",
      ],
    },
    {
      id: 'concierge',
      title: 'Portfolio Concierge',
      technique: 'grounded answers',
      blurb: 'Ask anything about my apps — grounded answers, right app picks',
      live: true,
      kind: 'chat',
      description:
        "A friendly guide to John's portfolio: it knows the published apps (live from the App Store), the web apps, and the tech behind them — and can recommend the right app for you.",
      starters: [
        'Which of your apps would suit my 6-year-old?',
        'What tech stack do you build with?',
        'Tell me about Cosmic Cadets',
        'What web apps has John built?',
      ],
    },
    {
      id: 'missions',
      title: 'Math Mission Maker',
      technique: 'schema-validated output',
      blurb: 'Playable missions from schema-validated JSON',
      live: true,
      kind: 'mission',
      description: '',
      starters: [],
    },
    {
      id: 'tour',
      title: 'Screenshot Tour',
      technique: 'image input',
      blurb: 'Gemini reads my real App Store screenshots and pins what each screen does',
      live: true,
      kind: 'tour',
      description:
        "Pick one of my apps and Gemini looks at its real App Store screenshots, then pins what each screen does. Every pin has to quote my store description word for word — my server checks each quote against the listing and each box against the image before anything is drawn, and the footer says how many pins made it. Tap a pin to see the sentence it's grounded in.",
      starters: TOUR_STARTERS.map((s) => s.label),
    },
    {
      // The id stays 'traps' whatever the stage is called, so ?stage=traps
      // links survive a rename.
      id: 'traps',
      title: 'Ran and Lied',
      technique: 'code execution',
      blurb: 'Guess what short Python prints, then see Gemini read it and run it',
      live: true,
      kind: 'traps',
      description: '',
      starters: [],
      // No card at all until GET /api/trap says a complete capture, reviewed
      // by John, is committed (agent-core/traps.mjs decides).
      ready: trapsReady,
    },
  ];

  readonly tourStarters = TOUR_STARTERS;
  private readonly defaultStage = this.stages[0].id;

  /** Gated stages whose ready() said yes. */
  private readonly unlocked = signal<ReadonlySet<string>>(new Set());
  readonly shownStages = computed(() =>
    this.stages.filter((s) => !s.ready || this.unlocked().has(s.id))
  );

  private readonly link = shareLink();
  readonly active = signal(this.canOpen(this.link.stage) ? this.link.stage! : this.defaultStage);
  readonly activeStage = computed(() => this.shownStages().find((s) => s.id === this.active()));

  /** The tour's open app: seeded from a share link, then kept so coming back
   *  to the tab reopens it (the component is rebuilt on every visit). */
  readonly tourApp = signal<number | null>(this.link.stage === 'tour' ? this.link.app : null);

  /** Set by the first card click, so a gate that opens late never pulls the
   *  visitor off a stage they chose. */
  private picked = false;

  constructor() {
    for (const s of this.stages) {
      const ready = s.ready;
      if (!ready) continue;
      // Async from the first step, so a gate that throws can't stop the app.
      Promise.resolve().then(() => ready()).then(
        (ok) => {
          if (!ok) return;
          this.unlocked.update((ids) => new Set(ids).add(s.id));
          if (this.link.stage === s.id && !this.picked && this.canOpen(s.id)) {
            this.open(s.id);
            setTimeout(() => this.revealActiveCard());
          }
        },
        () => { /* stays hidden */ }
      );
    }
  }

  // On a phone the stage cards scroll sideways, and a share link opens the
  // last one, off the end of the row. (Not afterNextRender: it added 2.8 kB.)
  ngAfterViewInit(): void {
    this.revealActiveCard();
  }

  pick(stageId: string): void {
    this.picked = true;
    this.open(stageId);
  }

  onTourApp(appId: number): void {
    this.tourApp.set(appId);
    this.syncUrl();
  }

  private open(stageId: string): void {
    this.active.set(stageId);
    this.syncUrl();
  }

  private canOpen(id: string | null): boolean {
    return this.shownStages().some((s) => s.live && s.id === id);
  }

  private revealActiveCard(): void {
    document.querySelector('.stage.active')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }

  /** Keep the address bar a working share link to the open stage (and the
   *  tour's open app), so any stage can be shared. The default stage needs
   *  no ?stage=. Other query params (utm_*) are left alone. */
  private syncUrl(): void {
    try {
      const url = new URL(location.href);
      url.searchParams.delete('stage');
      url.searchParams.delete('app');
      const stage = this.active();
      if (stage !== this.defaultStage) url.searchParams.set('stage', stage);
      if (stage === 'tour') {
        const app = this.tourApp();
        if (app !== null) url.searchParams.set('app', String(app));
      }
      if (url.href !== location.href) history.replaceState(history.state, '', url);
    } catch { /* no History API (sandboxed frame): the link just doesn't follow */ }
  }
}
