"use client";

import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type RefObject } from "react";
import { agentAvatarTone, agentExpression, type AgentAvatarState } from "@/lib/agent-avatar";
import { useReducedMotion } from "@/lib/use-reduced-motion";
import { AgentAvatarFace } from "./agent-avatar-face";
import { AGENT_AVATAR_SHAPE_FRAMES, AGENT_AVATAR_SMALL_BODY_WIDTH, agentAvatarShape, automationAgentAvatarBodyPath, automationAgentAvatarSmallBodyPath } from "../../../../agent/lib/automation-agent-avatar-art.ts";
import { cn } from "@/lib/utils";

/** Body images this page has already drawn, so an avatar mounted later shows them at once. */
const drawnBodies = new Set<string>();

/** True once the image at `href` is ready to paint. A null `href` is never asked for. */
function useBodyDrawn(href: string | null): boolean {
  const [drawn, setDrawn] = useState<string | null>(null);
  useLayoutEffect(() => {
    if (href === null) return;
    if (drawnBodies.has(href)) {
      setDrawn(href);
      return;
    }
    let live = true;
    const image = document.createElement("img");
    image.onload = () => {
      drawnBodies.add(href);
      if (live) setDrawn(href);
    };
    image.src = href;
    return () => {
      live = false;
      image.onload = null;
    };
  }, [href]);
  return href !== null && drawn === href;
}

/**
 * True once the avatar is drawn wider than the small body is sharp. Checked on
 * mount and again when its box or the screen scale changes, so zooming in or
 * moving to a denser screen still brings the full art. It never goes back.
 */
function useDrawnLarge(ref: RefObject<HTMLElement | null>): boolean {
  const [large, setLarge] = useState(false);
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node || large) return;
    const measure = () => {
      if (node.getBoundingClientRect().width * (window.devicePixelRatio || 1) > AGENT_AVATAR_SMALL_BODY_WIDTH * 1.25) setLarge(true);
    };
    const boxes = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    boxes?.observe(node);
    // A scale query matches one scale only, so it is asked again after each change.
    let scale: MediaQueryList | undefined;
    const rescale = () => {
      scale?.removeEventListener?.("change", rescale);
      scale = window.matchMedia?.(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
      scale?.addEventListener?.("change", rescale);
      measure();
    };
    rescale();
    return () => {
      boxes?.disconnect();
      scale?.removeEventListener?.("change", rescale);
    };
  }, [large, ref]);
  return large;
}

export function AgentAvatar({ path, state = "idle", engaged = false, className }: {
  path?: string;
  state?: AgentAvatarState;
  engaged?: boolean;
  className?: string;
}) {
  const ref = useRef<HTMLSpanElement>(null);
  const [hovered, setHovered] = useState(false);
  const reducedMotion = useReducedMotion();
  const tone = agentAvatarTone(path);
  const shape = agentAvatarShape(path);
  const frame = AGENT_AVATAR_SHAPE_FRAMES[shape];
  const mood = agentExpression(state);
  const phase = [...(path ?? "")].reduce((sum, char) => (sum * 31 + char.charCodeAt(0)) % 4096, 0);
  // Rows and chips draw the small body, a few kilobytes. Only an avatar drawn
  // larger than that body is sharp asks for the full art, and it keeps the
  // small one on screen until the full one has arrived.
  const small = automationAgentAvatarSmallBodyPath(tone, shape);
  const large = useDrawnLarge(ref);
  const smallDrawn = useBodyDrawn(small);
  const full = automationAgentAvatarBodyPath(tone, shape);
  const fullDrawn = useBodyDrawn(large ? full : null);
  const body = fullDrawn ? full : small;
  // A body that fails to load leaves the stand-in in place of a broken image.
  const [failedBody, setFailedBody] = useState<string>();
  useEffect(() => {
    const node = ref.current;
    if (!node) return;
    const area = node.closest("a, button, [role='option'], .agent-mention") ?? node;
    const enter = (event: Event) => {
      if ((event as PointerEvent).pointerType !== "touch") setHovered(true);
    };
    const leave = () => setHovered(false);
    area.addEventListener("pointerenter", enter);
    area.addEventListener("pointerleave", leave);
    return () => {
      area.removeEventListener("pointerenter", enter);
      area.removeEventListener("pointerleave", leave);
    };
  }, []);
  useEffect(() => {
    const node = ref.current;
    if (!node || reducedMotion || !(engaged || hovered)) return;
    let frame = 0;
    const follow = (event: PointerEvent) => {
      if (event.pointerType === "touch" || document.hidden) return;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const rect = node.getBoundingClientRect();
        const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));
        node.style.setProperty("--agent-look-x", `${clamp((event.clientX - rect.left - rect.width * .5) / Math.max(140, rect.width * .7), -1, 1) * 52}px`);
        node.style.setProperty("--agent-look-y", `${clamp((event.clientY - rect.top - rect.height * .42) / Math.max(140, rect.height * .65), -.2, 1) * 100}px`);
      });
    };
    window.addEventListener("pointermove", follow, { passive: true });
    return () => {
      window.removeEventListener("pointermove", follow);
      cancelAnimationFrame(frame);
      node.style.removeProperty("--agent-look-x");
      node.style.removeProperty("--agent-look-y");
    };
  }, [engaged, hovered, reducedMotion]);
  return (
    <span
      aria-hidden="true"
      className={cn("agent-avatar size-[26px]", `agent-tone-${tone}`, className)}
      data-expression={mood}
      data-engaged={engaged || hovered || undefined}
      data-avatar-state={state}
      data-avatar-shape={shape}
      ref={ref}
      style={{ "--agent-phase": `-${phase}ms` } as CSSProperties}
    >
      <svg className="agent-avatar-art" viewBox="0 0 1592 1529" focusable="false">
        <g className="agent-avatar-body">
          <g transform={frame.scale === 1 ? undefined : `translate(${frame.x} ${frame.y}) scale(${frame.scale})`}>
            {!smallDrawn && !fullDrawn && <g className="agent-avatar-stand-in">
              <ellipse cx={836} cy={810} rx={700} ry={550} fill="currentColor" />
              <ellipse cx={650} cy={735} rx={265} ry={280} fill="white" />
              <ellipse cx={1050} cy={720} rx={250} ry={265} fill="white" />
            </g>}
          </g>
          {failedBody !== body && <image href={body} width="1592" height="1529" onError={() => setFailedBody(body)} />}
          <g transform={frame.scale === 1 ? undefined : `translate(${frame.x} ${frame.y}) scale(${frame.scale})`}>
            <AgentAvatarFace mood={mood} className="agent-avatar-status-face" />
            <AgentAvatarFace mood="happy" className="agent-avatar-happy-face" />
          </g>
        </g>
      </svg>
    </span>
  );
}
