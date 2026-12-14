"use client";

import { useEffect, useRef, useState } from "react";
import { voiceLevel } from "@/lib/voice-level";
import { cn } from "@/lib/utils";

const BARS = 20;
const SAMPLE_MS = 70;
const MAX_HEIGHT_PX = 16;
const MIN_HEIGHT_PX = 2;

type AudioWindow = Window & { webkitAudioContext?: typeof AudioContext };

/**
 * Live microphone level while dictating: the newest loudness enters on the
 * right and scrolls left, and silence shows as a row of dots. It hides itself
 * when the browser cannot measure the mic, so dots always mean real quiet.
 */
export function VoiceLevelMeter({ className }: { className?: string }) {
  const bars = useRef<(HTMLSpanElement | null)[]>([]);
  const [available, setAvailable] = useState(true);
  const [running, setRunning] = useState(false);
  const [connected, setConnected] = useState(false);

  useEffect(() => {
    let closed = false;
    const unavailable = () => {
      if (!closed) setAvailable(false);
    };
    const Context = window.AudioContext ?? (window as AudioWindow).webkitAudioContext;
    if (typeof navigator.mediaDevices?.getUserMedia !== "function" || Context === undefined) {
      unavailable();
      return;
    }
    let context: AudioContext;
    try {
      // Created before the permission wait, while the mic click still counts as a gesture.
      context = new Context();
      // Bars show only once the mic is connected and audio is flowing, so waiting never passes for silence.
      context.addEventListener("statechange", () => {
        if (!closed) setRunning(context.state === "running");
      });
      setRunning(context.state === "running");
      void context.resume().catch(() => undefined);
    } catch {
      unavailable();
      return;
    }

    const levels = Array.from({ length: BARS }, () => 0);
    let stream: MediaStream | null = null;
    let frame = 0;

    const paint = () => {
      levels.forEach((level, index) => {
        const bar = bars.current[index];
        if (bar) bar.style.height = `${Math.max(MIN_HEIGHT_PX, Math.round(level * MAX_HEIGHT_PX))}px`;
      });
    };

    navigator.mediaDevices
      .getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: false } })
      .then((media) => {
        if (closed) {
          media.getTracks().forEach((track) => track.stop());
          return;
        }
        stream = media;
        const track = media.getAudioTracks()[0];
        if (track === undefined || track.readyState === "ended") {
          unavailable();
          return;
        }
        track.addEventListener("ended", unavailable);
        // A live but muted track supplies no audio, so it hides the bars like a missing stream.
        const syncTrack = () => {
          if (!closed) setConnected(!track.muted);
        };
        track.addEventListener("mute", syncTrack);
        track.addEventListener("unmute", syncTrack);
        const analyser = context.createAnalyser();
        analyser.fftSize = 2048;
        context.createMediaStreamSource(media).connect(analyser);
        if (context.state === "suspended") void context.resume().catch(() => undefined);
        const samples = new Float32Array(analyser.fftSize);
        let peak = 0;
        let lastPush = performance.now();
        // Every frame is measured; each bar keeps the loudest moment of its slot.
        const tick = (now: number) => {
          frame = requestAnimationFrame(tick);
          if (context.state !== "running" || track.muted) return;
          analyser.getFloatTimeDomainData(samples);
          peak = Math.max(peak, voiceLevel(samples));
          if (now - lastPush >= SAMPLE_MS) {
            lastPush = now;
            levels.shift();
            levels.push(peak);
            peak = 0;
            paint();
          }
        };
        frame = requestAnimationFrame(tick);
        syncTrack();
      })
      .catch(unavailable);

    return () => {
      closed = true;
      cancelAnimationFrame(frame);
      stream?.getTracks().forEach((track) => track.stop());
      void context.close().catch(() => undefined);
    };
  }, []);

  if (!available) return null;

  return (
    <div aria-hidden="true" className={cn("flex h-5 items-center gap-0.5 text-muted-foreground", !(running && connected) && "invisible", className)} data-testid="voice-level-meter">
      {Array.from({ length: BARS }, (_, index) => (
        <span
          className="h-0.5 w-0.5 shrink-0 rounded-full bg-current transition-[height] duration-75 ease-out motion-reduce:transition-none"
          key={index}
          ref={(node) => { bars.current[index] = node; }}
        />
      ))}
    </div>
  );
}
