// Draws every loader off the main thread, so a streaming reply never holds up a frame.
import { drawPuffle, puffleSample, type PuffleLoaderEpoch } from "@/lib/puffle-loader-scene";
import type { PuffleScene } from "@/lib/puffle-loader-svg";

export type PuffleWorkerMessage =
  | { type: "scene"; url: string }
  | { type: "attach"; id: number; canvas?: OffscreenCanvas; pixels: number; clock: PuffleLoaderEpoch }
  | { type: "clock"; id: number; clock: PuffleLoaderEpoch }
  | { type: "detach"; id: number };

type Mark = { context: OffscreenCanvasRenderingContext2D; pixels: number; clock: PuffleLoaderEpoch; active: boolean };

// Kept a while after detaching, for a remount of the same canvas.
const FORGET = 10_000;
const marks = new Map<number, Mark>();
let scene: PuffleScene | undefined;
let scheduled = false;

const now = () => performance.timeOrigin + performance.now();
const nextFrame = (callback: () => void) => typeof requestAnimationFrame === "function" ? requestAnimationFrame(callback) : setTimeout(callback, 16);

function frame() {
  scheduled = false;
  const time = now();
  let drawing = false;
  for (const mark of marks.values()) {
    if (!mark.active) continue;
    drawing = true;
    if (scene !== undefined) drawPuffle(mark.context, scene, puffleSample(mark.clock, time), mark.pixels);
  }
  if (drawing) schedule();
}

function schedule() {
  if (scheduled) return;
  scheduled = true;
  nextFrame(frame);
}

self.onmessage = ({ data }: MessageEvent<PuffleWorkerMessage>) => {
  if (data.type === "scene") {
    fetch(data.url).then(response => response.json()).then((loaded: PuffleScene) => { scene = loaded; schedule(); }, () => {});
    return;
  }
  const mark = marks.get(data.id);
  if (data.type === "attach") {
    const context = data.canvas?.getContext("2d") ?? mark?.context;
    if (!context) return;
    if (data.canvas) data.canvas.width = data.canvas.height = data.pixels;
    marks.set(data.id, { context, pixels: data.pixels, clock: data.clock, active: true });
  } else if (mark !== undefined && data.type === "clock") {
    mark.clock = data.clock;
  } else if (mark !== undefined && data.type === "detach") {
    mark.active = false;
    const { id } = data;
    setTimeout(() => { if (marks.get(id) === mark && !mark.active) marks.delete(id); }, FORGET);
  }
  schedule();
};
