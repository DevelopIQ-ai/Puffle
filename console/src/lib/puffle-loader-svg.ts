// Timeline maths for puffle's loader SVG (scripts/puffle-loader.svg), in seconds.
// The build stretches the artwork's grid loop from 6.42 to `loopEnd` to fit the word.
export const PUFFLE_LOADER_STRETCH = 2.16;
export const PUFFLE_LOADER_TIMES = {
  // The grid loops between these two.
  grid: 2.58,
  loopEnd: 6.42 + PUFFLE_LOADER_STRETCH,
  // The fold back after a reply continues from here.
  outro: 6.6 + PUFFLE_LOADER_STRETCH,
  // Before this a reply settles straight back to puffle.
  fold: 1.4,
  end: 9 + PUFFLE_LOADER_STRETCH,
} as const;

export const PUFFLE_LOADER_GRID_SCALE = 1.25;

type Spline = [number, number, number, number];
type Key = { at: number; numbers: number[] };
export type Track = { template: string[]; keys: Key[]; splines: Spline[] };

const NUMBER = /-?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/gi;

const bezier = (a: number, b: number, u: number) => 3 * (1 - u) ** 2 * u * a + 3 * (1 - u) * u ** 2 * b + u ** 3;
function solve([x1, , x2]: Spline, x: number) {
  let low = 0, high = 1;
  for (let step = 0; step < 50; step++) {
    const mid = (low + high) / 2;
    if (bezier(x1, x2, mid) < x) low = mid; else high = mid;
  }
  return (low + high) / 2;
}

function parseTrack(attributes: Record<string, string>, duration: number): Track {
  const values = attributes.values.split(";");
  const template = values[0].split(NUMBER);
  for (const value of values) {
    if (value.split(NUMBER).join("|") !== template.join("|")) throw new Error(`${attributes.attributeName} values do not share one shape`);
  }
  const times = attributes.keyTimes.split(";").map(Number);
  return {
    template,
    keys: values.map((value, index) => ({ at: times[index] * duration, numbers: (value.match(NUMBER) ?? []).map(Number) })),
    splines: attributes.keySplines.split(";").map(spline => spline.trim().split(/[\s,]+/).map(Number) as Spline),
  };
}

export function valueAt(track: Track, at: number): number[] {
  const { keys, splines } = track;
  if (at <= keys[0].at) return keys[0].numbers;
  for (let index = 0; index < keys.length - 1; index++) {
    const from = keys[index], to = keys[index + 1];
    if (at > to.at) continue;
    const length = to.at - from.at;
    const eased = length <= 0 ? 1 : bezier(splines[index][1], splines[index][3], solve(splines[index], (at - from.at) / length));
    return from.numbers.map((number, place) => number + (to.numbers[place] - number) * eased);
  }
  return keys[keys.length - 1].numbers;
}

const number = (value: number) => String(Math.round(value * 1_000) / 1_000);
export const puffleTrackText = (track: Track, numbers: number[]) => track.template.map((text, index) => text + (index < numbers.length ? number(numbers[index]) : "")).join("");

function element(tag: string, attributes: Record<string, string>, track: Track, timing: string) {
  const span = track.keys[track.keys.length - 1].at - track.keys[0].at;
  const kept = ["attributeName", "type"].filter(name => attributes[name] !== undefined).map(name => `${name}="${attributes[name]}"`).join(" ");
  return `<${tag} ${kept} ${timing} calcMode="spline" keyTimes="${track.keys.map(key => String(Math.round((key.at - track.keys[0].at) / span * 100_000) / 100_000)).join(";")}" keySplines="${track.splines.map(spline => spline.map(number).join(" ")).join(";")}" values="${track.keys.map(key => puffleTrackText(track, key.numbers)).join(";")}"/>`;
}

const ANIMATION = /<(animate|animateTransform)\b([^>]*?)\/>/g;
const attributesOf = (text: string) => Object.fromEntries([...text.matchAll(/([\w:-]+)="([^"]*)"/g)].map(([, name, value]) => [name, value]));

function rewriteAnimations(svg: string, rewrite: (tag: string, attributes: Record<string, string>, track: Track) => string) {
  return svg.replace(ANIMATION, (_, tag: string, text: string) => {
    const attributes = attributesOf(text);
    return rewrite(tag, attributes, parseTrack(attributes, Number.parseFloat(attributes.dur)));
  });
}

const { grid, loopEnd, outro, end, fold } = PUFFLE_LOADER_TIMES;
// How long the reply frame takes to gather into the middle dot.
export const PUFFLE_LOADER_BRIDGE = 0.3;
const EASE: Spline = [0.45, 0, 0.55, 1];
export const puffleEase = (x: number) => bezier(EASE[1], EASE[3], solve(EASE, Math.min(1, Math.max(0, x))));

export const puffleThinkingTime = (elapsed: number) => elapsed < grid ? elapsed : grid + (elapsed - grid) % (loopEnd - grid);

export const puffleOutroLength = (at: number) => PUFFLE_LOADER_BRIDGE + (at < fold ? 0 : end - outro);
const seconds = (value: number) => `${number(value)}s`;

export const retimeAnimations = (svg: string, edit: (attributes: Record<string, string>, track: Track) => Track | undefined) =>
  rewriteAnimations(svg, (tag, attributes, track) =>
    element(tag, attributes, edit(attributes, track) ?? track, `begin="0s" dur="${seconds(end)}" repeatCount="indefinite"`));

export const puffleStillSvg = (svg: string) => svg.replace(ANIMATION, "");

export type PuffleDot = { x: Track; y: Track; width: Track; height: Track; rx: Track; lit: Track; glow: Track };
export type PuffleScene = {
  body: Track;
  outline: Track;
  outlineFade: Track;
  bodyFade: Track;
  squash: Track;
  look: Track;
  tilt: Track;
  pop: Track;
  eyes: { squint: Track; shape: Track }[];
  gridFade: Track;
  dots: PuffleDot[];
};

// The timeline's animations in document order.
const ORDER = ["d", "y1", "y2", ...Array(9).fill(["x", "y", "width", "height", "rx"]).flat(),
  "opacity", "transform:scale", "transform:translate", "transform:rotate", "transform:scale",
  "transform:scale", "d", "transform:scale", "d", "opacity", "d", "opacity", ...Array(18).fill("opacity")];

export function puffleSceneFromSvg(svg: string): Omit<PuffleScene, "dots"> {
  const found = [...svg.matchAll(ANIMATION)].map(([, , text]) => attributesOf(text));
  const names = found.map(attributes => attributes.type === undefined ? attributes.attributeName : `${attributes.attributeName}:${attributes.type}`);
  if (names.join(" ") !== ORDER.join(" ")) throw new Error("the loader SVG no longer has the shape the scene reads");
  const tracks = found.map(attributes => parseTrack(attributes, Number.parseFloat(attributes.dur)));
  const at = (index: number) => tracks[index];
  return {
    body: at(0),
    bodyFade: at(48),
    squash: at(49),
    look: at(50),
    tilt: at(51),
    pop: at(52),
    eyes: [{ squint: at(53), shape: at(54) }, { squint: at(55), shape: at(56) }],
    outlineFade: at(57),
    outline: at(58),
    gridFade: at(59),
  };
}
