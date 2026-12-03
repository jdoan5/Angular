/** Guess My App's "New round", decided in a file of its own with no Angular
 *  imports, so game-round.test.mjs can hold it to the server's real
 *  loadGame (agent-core/game.mjs) under plain node --test. */

/** The token the next question carries after New round. A round the server
 *  sealed as over keeps its token: loadGame reads over:true and deals a fresh
 *  app, never the one just revealed. Sending no token instead let the server
 *  deal any app, the revealed one included (about 1 New round in 20). Only a
 *  token no 'game' event marked over is dropped: the stream broke between the
 *  reveal and the sealed round, and sending it back would resume the round
 *  whose answer is on screen. */
export function tokenForNewRound(token: string, over: boolean): string {
  return over ? token : '';
}
