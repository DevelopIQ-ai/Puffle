// The loader's 4x4 grid, spelling PUFFLE one letter per second while a turn thinks.
import { PUFFLE_LOADER_TIMES, type PuffleDot, type Track } from "./puffle-loader-svg";

type Spline = [number, number, number, number];
type Cell = [row: number, column: number];

export const PUFFLE_LOADER_SIZE = 4;
export const PUFFLE_LOADER_PITCH = 65;
export const PUFFLE_LOADER_DOT = 45;
export const PUFFLE_LOADER_LETTER = 1;

// Each letter's dots in the order they are drawn.
export const PUFFLE_LOADER_LETTERS: Cell[][] = [
  [[3, 0], [2, 0], [1, 0], [0, 0], [0, 1], [0, 2], [0, 3], [1, 3], [2, 3], [2, 2], [2, 1]],
  [[0, 0], [1, 0], [2, 0], [3, 0], [3, 1], [3, 2], [3, 3], [2, 3], [1, 3], [0, 3]],
  [[3, 0], [2, 0], [1, 0], [0, 0], [0, 1], [0, 2], [0, 3], [2, 1], [2, 2]],
  [[3, 0], [2, 0], [1, 0], [0, 0], [0, 1], [0, 2], [0, 3], [2, 1], [2, 2]],
  [[0, 0], [1, 0], [2, 0], [3, 0], [3, 1], [3, 2], [3, 3]],
  [[0, 3], [0, 2], [0, 1], [0, 0], [1, 0], [2, 0], [3, 0], [3, 1], [3, 2], [3, 3], [2, 1], [2, 2]],
];

const IO: Spline = [0.45, 0, 0.55, 1];
const OUT: Spline = [0.2, 0.9, 0.3, 1];
const SOFT: Spline = [0.37, 0, 0.63, 1];
const OFF = 0.06, ON = 1, FLASH = 0.9;
const GLOW_OFF = 0.03, GLOW_ON = 0.48;
const STROKE = 0.035;

type Entry = [at: number, value: number, ease?: Spline];
const track = (entries: Entry[]): Track => ({
  template: ["", ""],
  keys: entries.map(([at, value]) => ({ at, numbers: [value] })),
  splines: entries.slice(1).map(([, , ease]) => ease ?? IO),
});

function lit(row: number, column: number): Entry[] {
  const { grid, loopEnd, end } = PUFFLE_LOADER_TIMES;
  const letters = PUFFLE_LOADER_LETTERS.flatMap((cells, letter): Entry[] => {
    const stroke = cells.findIndex(([r, c]) => r === row && c === column);
    if (stroke < 0) return [];
    const slot = grid + letter * PUFFLE_LOADER_LETTER;
    const rise = slot + 0.04 + stroke * STROKE;
    return [[rise, OFF], [rise + 0.1, ON, OUT], [slot + 0.72, ON], [slot + 0.9, OFF, SOFT]];
  });
  return [[0, 0], [2.15, 0], [2.3, FLASH, OUT], [2.5, FLASH], [grid, OFF], ...letters, [loopEnd, OFF], [loopEnd + 0.4, OFF], [end, 0]];
}

const glowOf = (entries: Entry[]): Entry[] => entries.map(([at, value, ease]) => [at, value === 0 ? 0 : GLOW_OFF + (value - OFF) * (GLOW_ON - GLOW_OFF) / (ON - OFF), ease]);

/** The 16 dots: they spread out of the middle, spell the word while the grid loops, and gather back. */
export function puffleLetterDots(): PuffleDot[] {
  const { loopEnd, end } = PUFFLE_LOADER_TIMES;
  const centre = 250 - PUFFLE_LOADER_DOT / 2;
  const place = (index: number) => 250 + (index - (PUFFLE_LOADER_SIZE - 1) / 2) * PUFFLE_LOADER_PITCH - PUFFLE_LOADER_DOT / 2;
  const spread = (at: number) => track([[0, centre], [2.25, centre], [2.55, at, OUT], [loopEnd, at], [loopEnd + 0.2, centre], [end, centre]]);
  const constant = (value: number) => track([[0, value], [end, value]]);
  return Array.from({ length: PUFFLE_LOADER_SIZE ** 2 }, (_, index) => {
    const row = Math.floor(index / PUFFLE_LOADER_SIZE), column = index % PUFFLE_LOADER_SIZE;
    const light = lit(row, column);
    return {
      x: spread(place(column)),
      y: spread(place(row)),
      width: constant(PUFFLE_LOADER_DOT),
      height: constant(PUFFLE_LOADER_DOT),
      rx: constant(PUFFLE_LOADER_DOT / 2),
      lit: track(light),
      glow: track(glowOf(light)),
    };
  });
}
