"use client";

import { useEffect, useRef, type RefObject } from "react";
import { useReducedMotion } from "@/lib/use-reduced-motion";

/** The eyes are drawn nearly half again as large around the point between them, so they read at row size. */
const EYE_SCALE = 1.45;
const EYES_CENTER = { x: 251.7, y: 212 };
export const EYES_TRANSFORM = `translate(${EYES_CENTER.x} ${EYES_CENTER.y}) scale(${EYE_SCALE}) translate(${-EYES_CENTER.x} ${-EYES_CENTER.y})`;

/** How far inside the body's outline the eyes stop: past its 26-unit stroke, with a little room. */
const EDGE_ROOM = 26;
/** Points round one eye's edge from its centre, each with the direction it faces. */
const EDGE_OFFSETS: readonly (readonly [number, number, number, number])[] = [
  [0, -37, 0, -1], [0, 37, 0, 1],
  [-10, -33, -0.7, -0.7], [10, -33, 0.7, -0.7], [-10, 33, -0.7, 0.7], [10, 33, 0.7, 0.7],
  [-14, -22, -1, 0], [-14, 0, -1, 0], [-14, 22, -1, 0], [14, -22, 1, 0], [14, 0, 1, 0], [14, 22, 1, 0],
];
const EYE_EDGE = [218.1, 285.3].flatMap((x) => EDGE_OFFSETS.map(([dx, dy, nx, ny]) => ({ x: x + dx, y: EYES_CENTER.y + dy, nx, ny })));

/** Whether both eyes, moved by (x, y), sit inside the body with room to spare. */
function fits(body: SVGGeometryElement, x: number, y: number): boolean {
  return EYE_EDGE.every((point) => body.isPointInFill(new DOMPoint(
    EYES_CENTER.x + EYE_SCALE * (point.x + x - EYES_CENTER.x) + point.nx * EDGE_ROOM,
    EYES_CENTER.y + EYE_SCALE * (point.y + y - EYES_CENTER.y) + point.ny * EDGE_ROOM,
  )));
}

/** The furthest the eyes can go toward (x, y) and still sit inside the body. */
function within(body: SVGGeometryElement, x: number, y: number): [number, number] {
  if (fits(body, x, y)) return [x, y];
  let inside = 0;
  let outside = 1;
  for (let step = 0; step < 12; step += 1) {
    const middle = (inside + outside) / 2;
    if (fits(body, x * middle, y * middle)) inside = middle;
    else outside = middle;
  }
  return [x * inside, y * inside];
}

const between = (low: number, high: number) => low + Math.random() * (high - low);

/** The eyes chase their target on a spring: a glance lands in about 140ms, overshoots a little and settles. */
const STIFFNESS = 700;
const DAMPING = 24;
/** Moving eyes stretch along their path and thin across it, up to this much at full speed. */
const MAX_STRETCH = 0.16;
const STRETCH_PER_SPEED = 0.00024;

/** A blink is a lid: it shuts from the top in about 90ms, stays shut briefly and opens with a slight overshoot. */
const BLINK: Keyframe[] = [
  { transform: "scaleY(1)", easing: "cubic-bezier(0.55, 0, 1, 0.45)" },
  { transform: "scaleY(0.06)", offset: 0.27 },
  { transform: "scaleY(0.06)", offset: 0.55, easing: "cubic-bezier(0.2, 0.8, 0.3, 1.25)" },
  { transform: "scaleY(1)" },
];
const BLINK_MS = 340;

const round = (value: number) => Math.round(value * 100) / 100;

/** The eyes' position and velocity, driven toward a target one frame at a time while they move. */
function eyeRig(group: SVGGElement) {
  let x = 0, y = 0, vx = 0, vy = 0, targetX = 0, targetY = 0, frame = 0, last = 0;
  const { x: cx, y: cy } = EYES_CENTER;
  const render = () => {
    const speed = Math.hypot(vx, vy);
    if (speed < 1) { group.setAttribute("transform", `translate(${round(x)} ${round(y)})`); return; }
    const stretch = 1 + Math.min(MAX_STRETCH, speed * STRETCH_PER_SPEED);
    const angle = round((Math.atan2(vy, vx) * 180) / Math.PI);
    group.setAttribute("transform", `translate(${round(x)} ${round(y)}) rotate(${angle} ${cx} ${cy}) translate(${cx} ${cy}) scale(${round(stretch)} ${round(1 / stretch)}) translate(${-cx} ${-cy}) rotate(${-angle} ${cx} ${cy})`);
  };
  const step = (now: number) => {
    const elapsed = Math.min((now - last) / 1000, 1 / 30);
    last = now;
    // Two half steps keep the spring steady when a frame runs long.
    for (let index = 0; index < 2; index += 1) {
      const dt = elapsed / 2;
      vx += (STIFFNESS * (targetX - x) - DAMPING * vx) * dt;
      vy += (STIFFNESS * (targetY - y) - DAMPING * vy) * dt;
      x += vx * dt;
      y += vy * dt;
    }
    if (Math.hypot(targetX - x, targetY - y) < 0.05 && Math.hypot(vx, vy) < 1) {
      x = targetX; y = targetY; vx = 0; vy = 0;
      render();
      frame = 0;
      return;
    }
    render();
    frame = requestAnimationFrame(step);
  };
  return {
    aim(nextX: number, nextY: number) {
      targetX = nextX;
      targetY = nextY;
      if (frame === 0) { last = performance.now(); frame = requestAnimationFrame(step); }
    },
    /** Where the eyes are headed. */
    target(): [number, number] { return [targetX, targetY]; },
    stop() { cancelAnimationFrame(frame); frame = 0; },
  };
}

/** The reachable look nearest to (x, y), tried a little lower or higher where the body leaves more room. */
function roomiest(body: SVGGeometryElement, x: number, y: number): [number, number] {
  let best: [number, number] = [0, 0];
  for (const dy of [0, 14, -14, 28]) {
    const point = within(body, x, y + dy);
    if (Math.hypot(...point) > Math.hypot(...best) + 4) best = point;
  }
  return best;
}

/** How long the pointer rests before the eyes roam on their own again. */
const FOLLOW_REST_MS = 900;

/** While `active`, the eyes roam the body at random and follow the pointer across `area`, then settle in the middle. */
export function useGlance(
  active: boolean,
  body: RefObject<SVGPathElement | null>,
  eyes: RefObject<SVGGElement | null>,
  area?: RefObject<HTMLElement | null>,
) {
  const reducedMotion = useReducedMotion();
  const rig = useRef<ReturnType<typeof eyeRig> | null>(null);
  useEffect(() => () => rig.current?.stop(), []);
  useEffect(() => {
    const shape = body.current;
    const group = eyes.current;
    if (!active || reducedMotion || !shape || !group || typeof group.animate !== "function") return;
    const eyeRigNow = rig.current ??= eyeRig(group);
    let stopped = false;
    let movedAt = -Infinity;
    const timers = new Set<number>();
    const wait = (ms: number) => new Promise<void>((resolve) => {
      const timer = window.setTimeout(() => { timers.delete(timer); resolve(); }, ms);
      timers.add(timer);
    });
    const following = () => performance.now() - movedAt < FOLLOW_REST_MS;
    const look = (x: number, y: number) => eyeRigNow.aim(...roomiest(shape, x, y));
    const glance = () => {
      const angle = Math.random() * Math.PI * 2;
      const reach = between(30, 58);
      look(Math.cos(angle) * reach, Math.sin(angle) * reach * 0.75);
    };
    // A blink sometimes moves the gaze while the lids are shut, so the eyes open somewhere new.
    const blink = async (shift: boolean) => {
      for (const eye of Array.from(group.children)) eye.animate(BLINK, { duration: BLINK_MS });
      if (shift) { await wait(BLINK_MS * 0.35); if (!stopped && !following()) glance(); await wait(BLINK_MS * 0.65); }
      else await wait(BLINK_MS);
    };
    // The pointer steers the eyes: across the area is left to right, and its height is up and down.
    const zone = area?.current ?? null;
    const steer = (event: PointerEvent) => {
      if (zone === null) return;
      movedAt = performance.now();
      const box = zone.getBoundingClientRect();
      eyeRigNow.aim(...within(shape, ((event.clientX - box.left) / box.width - 0.5) * 120, ((event.clientY - box.top) / box.height - 0.5) * 80));
    };
    zone?.addEventListener("pointermove", steer);
    void (async () => {
      while (!stopped) {
        await wait(between(650, 1500));
        if (stopped) return;
        if (following()) continue;
        if (Math.random() < 0.3) { await blink(Math.random() < 0.5); continue; }
        if (Math.random() < 0.25) { eyeRigNow.aim(0, 0); continue; }
        glance();
        // Now and then a small correction, the way eyes settle onto what they found.
        if (Math.random() < 0.35) {
          await wait(between(220, 380));
          if (stopped || following()) continue;
          const [x, y] = eyeRigNow.target();
          look(x + between(-10, 10), y + between(-8, 8));
        }
      }
    })();
    return () => {
      stopped = true;
      zone?.removeEventListener("pointermove", steer);
      timers.forEach((timer) => window.clearTimeout(timer));
      eyeRigNow.aim(0, 0);
    };
  }, [active, reducedMotion, body, eyes, area]);
}
