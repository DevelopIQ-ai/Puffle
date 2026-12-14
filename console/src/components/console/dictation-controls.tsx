"use client";

import { CheckIcon, XIcon } from "@/components/ui/icons";
import { useEffect, useState } from "react";
import { PromptInputButton } from "@/components/ai-elements/prompt-input";
import { Hint } from "@/components/ui/hint";
import { VoiceLevelMeter } from "./voice-level-meter";

const CONTROL = "size-8 rounded-full text-muted-foreground hover:text-foreground";

function formatElapsed(seconds: number): string {
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

/** Seconds since the microphone started listening, ticking once a second. */
function useElapsedSeconds(running: boolean): number {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    if (!running) return;
    const started = Date.now();
    setSeconds(0);
    const timer = setInterval(() => setSeconds(Math.floor((Date.now() - started) / 1000)), 250);
    return () => clearInterval(timer);
  }, [running]);
  return seconds;
}

/**
 * The composer's right-hand controls while dictating: cancel, the live voice
 * level, how long it has been listening, and done.
 */
export function DictationControls({
  onCancel,
  onDone,
  status
}: {
  onCancel: () => void;
  onDone: () => void;
  status: "starting" | "listening" | "stopping";
}) {
  const seconds = useElapsedSeconds(status !== "starting");

  return (
    <div className="flex items-center gap-1" data-testid="dictation-controls">
      <Hint label="Cancel">
        <PromptInputButton aria-label="Cancel dictation" className={CONTROL} onClick={onCancel} type="button">
          <XIcon aria-hidden="true" className="size-4" />
        </PromptInputButton>
      </Hint>
      <VoiceLevelMeter className="mx-1" />
      <span aria-hidden="true" className="w-8 text-muted-foreground text-caption tabular-nums">{formatElapsed(seconds)}</span>
      <Hint label="Done">
        <PromptInputButton
          aria-label="Stop dictation"
          className={CONTROL}
          disabled={status === "stopping"}
          onClick={onDone}
          type="button"
        >
          <CheckIcon aria-hidden="true" className="size-4" />
        </PromptInputButton>
      </Hint>
    </div>
  );
}
