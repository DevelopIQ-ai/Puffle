"use client";

import { useEffect, useState, type CSSProperties } from "react";
import { PUFFLE_BODY, PUFFLE_LEFT_EYE, PUFFLE_RIGHT_EYE } from "@/components/puffle-shape";
import { agentAvatarTone } from "@/lib/agent-avatar";
import { agentAvatarShape, automationAgentAvatarBodyPath } from "../../../../agent/lib/automation-agent-avatar-art.ts";
import { useReducedMotion } from "@/lib/use-reduced-motion";
import { cn } from "@/lib/utils";
import { AgentAvatar } from "./agent-avatar";

/** Agents already shown in this tab, so a remount or a re-sent receipt never hatches one twice. */
const shown = new Set<string>();
/** Creation calls this tab watched run, so only a receipt that lands in front of the person hatches. */
const watched = new Set<string>();

export function noteAgentCreationWatched(toolCallId: string) { watched.add(toolCallId); }
export function agentCreationWatched(toolCallId: string): boolean { return watched.has(toolCallId); }

export type AgentBirthStage = "egg" | "hatch" | "awake" | "rest";

const EGG_MS = 750;
const EGG_WAIT_MS = 1_600;
const WAKE_MS = 520;
const REST_MS = 1_200;

/** Whether the agent's body art has loaded, so it pops out drawn rather than blank. */
function useBodyLoaded(avatarPath: string | undefined, wanted: boolean): boolean {
  const src = avatarPath === undefined ? undefined : automationAgentAvatarBodyPath(agentAvatarTone(avatarPath), agentAvatarShape(avatarPath));
  const [loaded, setLoaded] = useState<string>();
  useEffect(() => {
    if (!wanted || src === undefined) return;
    let current = true;
    const image = new Image();
    const done = () => { if (current) setLoaded(src); };
    image.onload = done;
    image.onerror = done;
    image.src = src;
    if (image.complete) done();
    return () => { current = false; };
  }, [src, wanted]);
  return src !== undefined && loaded === src;
}

/**
 * Where a new agent's card is in its first appearance. Only a card that arrives
 * while the chat watches plays it; history, a reload or a remount starts at rest.
 * The egg holds until the agent's art is ready, or `settled` says it never will be.
 */
export function useAgentBirth(agentId: string, live: boolean, avatarPath: string | undefined, settled: boolean): AgentBirthStage {
  const reducedMotion = useReducedMotion();
  const [stage, setStage] = useState<AgentBirthStage>(() => live && !reducedMotion && !shown.has(agentId) ? "egg" : "rest");
  const [eggDone, setEggDone] = useState(false);
  const bodyLoaded = useBodyLoaded(avatarPath, stage === "egg");
  const ready = avatarPath === undefined ? settled : bodyLoaded;
  useEffect(() => { shown.add(agentId); }, [agentId]);
  useEffect(() => {
    if (stage !== "egg") return;
    const least = window.setTimeout(() => setEggDone(true), EGG_MS);
    const most = window.setTimeout(() => setStage("hatch"), EGG_WAIT_MS);
    return () => { window.clearTimeout(least); window.clearTimeout(most); };
  }, [stage]);
  useEffect(() => {
    if (stage === "egg" && eggDone && ready) setStage("hatch");
  }, [stage, eggDone, ready]);
  useEffect(() => {
    if (stage !== "hatch" && stage !== "awake") return;
    const next = window.setTimeout(() => setStage(stage === "hatch" ? "awake" : "rest"), stage === "hatch" ? WAKE_MS : REST_MS);
    return () => window.clearTimeout(next);
  }, [stage]);
  useEffect(() => { if (reducedMotion) setStage("rest"); }, [reducedMotion]);
  return stage;
}

/**
 * A new agent's Puffle: a dotted outline gathers itself, pops into the agent's
 * own body eyes shut, opens them to look around, then settles into its resting face.
 */
export function AgentBirthMark({ stage, avatarPath, className }: { stage: AgentBirthStage; avatarPath?: string; className?: string }) {
  return (
    <span aria-hidden className={cn("agent-birth relative inline-flex shrink-0", className)} data-birth-stage={stage}>
      {stage !== "rest" && <svg className="agent-birth-egg" viewBox="-16 -16 532 532">
        <path
          d={PUFFLE_BODY}
          fill="none"
          stroke="currentColor"
          pathLength={100}
          strokeDasharray="0 2.5"
          strokeLinecap="round"
          strokeLinejoin="round"
          strokeWidth={26}
        />
        <g fill="currentColor">
          <path d={PUFFLE_LEFT_EYE.open} />
          <path d={PUFFLE_RIGHT_EYE.open} />
        </g>
      </svg>}
      {(stage === "hatch" || stage === "awake") && <span className={cn("agent-birth-glow", `agent-tone-${agentAvatarTone(avatarPath)}`)} />}
      {stage !== "egg" && <span className="agent-birth-body">
        <AgentAvatar path={avatarPath} state="idle" engaged={stage === "awake"} className="size-full" />
      </span>}
      {(stage === "hatch" || stage === "awake") && <span className={cn("agent-birth-sparks", `agent-tone-${agentAvatarTone(avatarPath)}`)}>
        {Array.from({ length: 8 }, (_, index) => <span key={index} style={{ "--spark": index } as CSSProperties} />)}
      </span>}
    </span>
  );
}
