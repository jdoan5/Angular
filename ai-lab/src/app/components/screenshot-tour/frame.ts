/** How the Screenshot Tour frames an app's screenshots. A file of its own,
 *  with no Angular imports, so agent-core/tours.test.mjs can hold it to the
 *  server's sizes under plain node --test. */

/** 'iphone' for every app but an iPad-only one, which the server tours on
 *  its iPad screenshots (tourShots in agent-core/tours.mjs). */
export type Device = 'iphone' | 'ipad';

/** The box each device's screenshots are fetched at (SHOT_SIZES in
 *  agent-core/tours.mjs). As the <img> width and height they reserve the
 *  frame's shape before the picture loads: a tall phone, or a 3:4 portrait
 *  iPad. Pins are placed in % of the image either way, as box_2d is. */
export const FRAME_SIZE: Readonly<Record<Device, { width: number; height: number }>> = {
  iphone: { width: 600, height: 1300 },
  ipad: { width: 600, height: 800 },
};

/** What an iPad frame changes from the stylesheet's phone frame, bound
 *  inline because that stylesheet sits at its 4 kB budget. Wider below
 *  600px, so the iPad's denser screens stay legible: 88% of the carousel,
 *  at most 300px. From 600px up the stylesheet's flex wins (!important) and
 *  the four frames share the row as a phone's do; a fixed width there put
 *  the fourth out of sight. Squarer corners, the picture's 5px inside them
 *  (.frame's padding). */
export const IPAD_FRAME = { flex: '0 0 min(88%, 300px)', radius: 14, imageRadius: 9 } as const;

/** The frame for what is on screen: the tour's own device once one is drawn
 *  (an iPad tour records 'ipad'; its shots are what the boxes were measured
 *  on), else the strip's. Anything else, a strip or tour from before iPad
 *  tours included, is an iPhone. */
export function frameDevice(
  tour: { device?: unknown } | null | undefined,
  app: { device?: unknown } | null | undefined,
): Device {
  return (tour?.device ?? app?.device) === 'ipad' ? 'ipad' : 'iphone';
}
