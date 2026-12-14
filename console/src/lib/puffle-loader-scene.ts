// Draws puffle's loader from its scene on any 2D canvas, so it can run in a worker.
import {
  PUFFLE_LOADER_BRIDGE,
  PUFFLE_LOADER_GRID_SCALE,
  PUFFLE_LOADER_TIMES,
  puffleEase,
  puffleThinkingTime,
  puffleTrackText,
  valueAt,
  type PuffleScene,
  type Track,
} from "./puffle-loader-svg";

// Epoch milliseconds.
export type PuffleLoaderEpoch = { startedAt: number; doneAt?: number };
export type PuffleSample = (track: Track) => number[];

export function puffleSample(clock: PuffleLoaderEpoch, now: number): PuffleSample {
  const { startedAt, doneAt } = clock;
  if (doneAt === undefined) {
    const at = puffleThinkingTime(Math.max(0, now - startedAt) / 1_000);
    return track => valueAt(track, at);
  }
  const from = puffleThinkingTime(Math.max(0, doneAt - startedAt) / 1_000);
  const target = from < PUFFLE_LOADER_TIMES.fold ? PUFFLE_LOADER_TIMES.end : PUFFLE_LOADER_TIMES.outro;
  const since = Math.max(0, now - doneAt) / 1_000;
  if (since >= PUFFLE_LOADER_BRIDGE) {
    const at = Math.min(PUFFLE_LOADER_TIMES.end, target + since - PUFFLE_LOADER_BRIDGE);
    return track => valueAt(track, at);
  }
  const eased = puffleEase(since / PUFFLE_LOADER_BRIDGE);
  return track => {
    const start = valueAt(track, from), stop = valueAt(track, target);
    return start.map((value, index) => value + (stop[index] - value) * eased);
  };
}

export const puffleReplyTime = ({ startedAt, doneAt }: PuffleLoaderEpoch) =>
  doneAt === undefined ? undefined : puffleThinkingTime(Math.max(0, doneAt - startedAt) / 1_000);

const BOX = 508;
const FACE: [number, number] = [251.73, 212];
const EYES = [218.1165, 285.351];
const DARK = "#050607";
const OUTLINE = "#c3c8cf";
const EYE = "#e3e6ea";
const LIT = ["#dfe3e8", "#ffffff"];
const COVER = 0.403;

type Context = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

function gradient(context: Context, top: number, bottom: number, [from, to]: string[]) {
  const fill = context.createLinearGradient(0, top, 0, bottom);
  fill.addColorStop(0, from);
  fill.addColorStop(1, to);
  return fill;
}

export function drawPuffle(context: Context, scene: PuffleScene, sample: PuffleSample, pixels: number) {
  const unit = pixels / BOX;
  context.setTransform(1, 0, 0, 1, 0, 0);
  context.clearRect(0, 0, pixels, pixels);
  const path = (track: Track) => new Path2D(puffleTrackText(track, sample(track)));
  const base = () => context.setTransform(unit, 0, 0, unit, 4 * unit, 4 * unit);

  const bodyFade = sample(scene.bodyFade)[0];
  if (bodyFade > 0.001) {
    context.save();
    base();
    context.globalAlpha = bodyFade;
    const [squashX, squashY = squashX] = sample(scene.squash);
    context.translate(250, 500);
    context.scale(squashX, squashY);
    context.translate(-250, -500);
    context.fillStyle = DARK;
    context.fill(path(scene.body));

    context.save();
    const [lookX, lookY = 0] = sample(scene.look);
    const [angle, turnX = 0, turnY = 0] = sample(scene.tilt);
    const [popX, popY = popX] = sample(scene.pop);
    context.translate(lookX, lookY);
    context.translate(turnX, turnY);
    context.rotate(angle * Math.PI / 180);
    context.translate(-turnX, -turnY);
    context.translate(...FACE);
    context.scale(popX * 1.2, popY * 1.2);
    context.translate(-FACE[0], -FACE[1]);
    scene.eyes.forEach((eye, index) => {
      const [squintX, squintY = squintX] = sample(eye.squint);
      context.save();
      context.translate(EYES[index], FACE[1]);
      context.scale(squintX, squintY);
      context.translate(-EYES[index], -FACE[1]);
      context.fillStyle = EYE;
      context.fill(path(eye.shape));
      context.restore();
    });
    context.restore();

    const outlineFade = sample(scene.outlineFade)[0];
    if (outlineFade > 0.001) {
      context.globalAlpha = bodyFade * outlineFade;
      context.lineWidth = 14;
      context.lineJoin = "round";
      context.strokeStyle = OUTLINE;
      context.stroke(path(scene.outline));
    }
    context.restore();
  }

  const gridFade = sample(scene.gridFade)[0];
  if (gridFade > 0.001) {
    context.save();
    base();
    context.translate(250, 250);
    context.scale(PUFFLE_LOADER_GRID_SCALE, PUFFLE_LOADER_GRID_SCALE);
    context.translate(-250, -250);
    for (const dot of scene.dots) {
      const [x] = sample(dot.x), [y] = sample(dot.y), [width] = sample(dot.width), [height] = sample(dot.height), [rx] = sample(dot.rx);
      const shape = new Path2D();
      shape.roundRect(x, y, width, height, Math.min(rx, width / 2, height / 2));
      context.globalAlpha = gridFade;
      context.fillStyle = DARK;
      context.fill(shape);
      const light = sample(dot.lit)[0] * COVER, glow = sample(dot.glow)[0];
      context.fillStyle = gradient(context, y, y + height, LIT);
      for (const level of [light, glow]) {
        if (level <= 0.001) continue;
        context.globalAlpha = gridFade * level;
        context.fill(shape);
      }
    }
    context.restore();
  }
}
