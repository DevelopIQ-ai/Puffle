"use client";

import { useEffect, useLayoutEffect, useMemo, useRef } from "react";

import { drawPuffle, puffleReplyTime, puffleSample, type PuffleLoaderEpoch } from "@/lib/puffle-loader-scene";
import { puffleOutroLength, type PuffleScene } from "@/lib/puffle-loader-svg";
import { PUFFLE_LOADER_VERSION } from "@/lib/puffle-loader-version";
import { useReducedMotion } from "@/lib/use-reduced-motion";
import { cn } from "@/lib/utils";
import type { PuffleWorkerMessage } from "./puffle-loader.worker";

// `performance.now()` times.
export type PuffleLoaderClock = { startedAt: number; doneAt?: number };

const file = (name: string) => `/puffle-loader/${name}?v=${PUFFLE_LOADER_VERSION}`;
const STILL = file("still.svg");
const STILL_WAITING = file("still-waiting.svg");
const SCENE = file("scene.json");

// Test DOMs have no canvas paths, so the mark stays still there.
const canDraw = () => typeof window !== "undefined" && typeof Path2D === "function" && typeof Path2D.prototype.roundRect === "function";
const offThread = () => typeof Worker === "function" && typeof HTMLCanvasElement.prototype.transferControlToOffscreen === "function";

let worker: Worker | null | undefined;
function loaderWorker() {
  if (worker === undefined) {
    try {
      worker = new Worker(new URL("./puffle-loader.worker.ts", import.meta.url), { type: "module" });
      worker.postMessage({ type: "scene", url: new URL(SCENE, location.href).href } satisfies PuffleWorkerMessage);
    } catch {
      worker = null;
    }
  }
  return worker;
}
const send = (message: PuffleWorkerMessage, transfer: Transferable[] = []) => worker?.postMessage(message, transfer);

// Fallback when the worker cannot draw.
let scene: PuffleScene | undefined;
let sceneLoad: Promise<void> | undefined;
const loadScene = () => sceneLoad ??= fetch(SCENE).then(response => response.json()).then((loaded: PuffleScene) => { scene = loaded; }, () => {});

const ids = new WeakMap<HTMLCanvasElement, number>();
let nextId = 1;
const epochOf = (clock: PuffleLoaderClock): PuffleLoaderEpoch => ({
  startedAt: performance.timeOrigin + clock.startedAt,
  doneAt: clock.doneAt === undefined ? undefined : performance.timeOrigin + clock.doneAt,
});

// A background, not an img, so the mark never counts as transcript media.
export function PuffleStill({ className, tone }: { className?: string; tone?: "waiting" }) {
  // Orange and still, as Devin marks a session that waits on the person.
  return <span aria-hidden="true" className={cn("puffle-mark puffle-mark-raster block bg-contain bg-center bg-no-repeat", className)}
    data-puffle-mark-tone={tone} style={{ backgroundImage: `url(${tone === "waiting" ? STILL_WAITING : STILL})` }} />;
}

/** Puffle folding into the grid while a turn thinks and back once the reply starts. */
export function PuffleLoader({ clock, onSettled, className }: { clock: PuffleLoaderClock; onSettled?: () => void; className?: string }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const settled = useRef(onSettled);
  const reducedMotion = useReducedMotion();
  const playing = !reducedMotion && canDraw();
  const epoch = useMemo(() => epochOf({ startedAt: clock.startedAt, doneAt: clock.doneAt }), [clock.startedAt, clock.doneAt]);
  const current = useRef(epoch);
  useEffect(() => { settled.current = onSettled; }, [onSettled]);

  useLayoutEffect(() => {
    const element = canvas.current;
    if (!playing || element === null) return;
    const pixels = Math.max(1, Math.round(element.getBoundingClientRect().width * devicePixelRatio));
    if (offThread() && loaderWorker() !== null) {
      let id = ids.get(element);
      if (id === undefined) {
        id = nextId++;
        ids.set(element, id);
        const offscreen = element.transferControlToOffscreen();
        send({ type: "attach", id, canvas: offscreen, pixels, clock: current.current }, [offscreen]);
      } else {
        send({ type: "attach", id, pixels, clock: current.current });
      }
      const attached = id;
      return () => send({ type: "detach", id: attached });
    }
    element.width = element.height = pixels;
    const context = element.getContext("2d");
    void loadScene();
    let frame = 0;
    const tick = () => {
      if (scene !== undefined && context !== null) drawPuffle(context, scene, puffleSample(current.current, performance.timeOrigin + performance.now()), pixels);
      frame = requestAnimationFrame(tick);
    };
    tick();
    return () => cancelAnimationFrame(frame);
  }, [playing]);

  useEffect(() => {
    current.current = epoch;
    const id = canvas.current === null ? undefined : ids.get(canvas.current);
    if (id !== undefined) send({ type: "clock", id, clock: epoch });
  }, [epoch]);

  useEffect(() => {
    if (clock.doneAt === undefined) return;
    if (!playing) { settled.current?.(); return; }
    const end = clock.doneAt + puffleOutroLength(puffleReplyTime(epoch) ?? 0) * 1_000;
    const timer = window.setTimeout(() => settled.current?.(), Math.max(0, end - performance.now()));
    return () => window.clearTimeout(timer);
  }, [playing, clock.doneAt, epoch]);

  if (!playing) return <PuffleStill className={className} />;
  return <canvas ref={canvas} aria-hidden="true" className={cn("puffle-mark puffle-mark-raster block", className)} />;
}
