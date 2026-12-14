"use client";

import { MessageAction } from "@/components/ai-elements/message";
import { readAloudText, startReading } from "@/lib/read-aloud";
import { StopIcon, VolumeIcon } from "@/components/ui/icons";
import { useEffect, useRef, useState } from "react";

export function ReadAloudAction({ messageId, text }: { messageId: string | readonly string[]; text: string }) {
  const [supported, setSupported] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [failed, setFailed] = useState(false);
  const stop = useRef<(() => void) | undefined>(undefined);

  useEffect(() => {
    setSupported(typeof window.speechSynthesis?.speak === "function" && typeof window.SpeechSynthesisUtterance === "function");
    const cancel = () => stop.current?.();
    window.addEventListener("pagehide", cancel);
    return () => {
      window.removeEventListener("pagehide", cancel);
      cancel();
    };
  }, [text]);

  const label = !supported ? "Read aloud is not supported in this browser" : playing ? "Stop reading" : "Read aloud";
  return <>
    <MessageAction
      aria-pressed={playing}
      disabled={!supported}
      tooltip={label}
      onClick={event => {
        if (playing) {
          stop.current?.();
          return;
        }
        const selector = (typeof messageId === "string" ? [messageId] : messageId)
          .map(id => `[data-read-aloud-content="${CSS.escape(id)}"]`).join(",");
        const content = event.currentTarget.closest('[role="log"]')?.querySelectorAll<HTMLElement>(selector);
        const spokenText = Array.from(content ?? [], readAloudText).filter(Boolean).join("\n\n");
        if (!spokenText) {
          setFailed(true);
          return;
        }
        setFailed(false);
        setPlaying(true);
        stop.current = startReading(spokenText, error => {
          setPlaying(false);
          setFailed(error);
        });
      }}
    >
      {playing ? <StopIcon aria-hidden="true" className="size-[15px] fill-current" /> : <VolumeIcon aria-hidden="true" className="size-[15px]" />}
    </MessageAction>
    {failed && <span className="text-caption text-destructive" role="status">Could not read aloud. Try again.</span>}
  </>;
}
