import { AfterViewInit, Component, input, output } from '@angular/core';
import type { Receipts } from './sources';

/** What a finished answer stands on: a collapsed "Sources (n)" disclosure,
 *  and the app's card when a Guess My App round ends. The chat renders it
 *  only once an answer is complete, so it appears (and is read) once, never
 *  chunk by chunk. Its own component for the 4 kB style budget. Every string
 *  is interpolated as text; the only hrefs passed links.ts's allowlist. */
@Component({
  selector: 'app-answer-receipts',
  templateUrl: './receipts.html',
  styleUrl: './receipts.scss',
})
export class AnswerReceipts implements AfterViewInit {
  readonly receipts = input.required<Receipts>();
  /** New round shows only on the latest answer while nothing is streaming:
   *  an older card's button would wipe a round already under way. */
  readonly canRestart = input(false);
  readonly newRound = output<void>();
  /** Emitted once it is in the DOM. It is deferred, so it lands after the
   *  chat's own scroll, and the chat scrolls on to it. */
  readonly rendered = output<void>();

  // Not afterNextRender: it pulls about 3 kB into the first load.
  ngAfterViewInit(): void {
    this.rendered.emit();
  }
}
