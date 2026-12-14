"use client";

import { useEffect, useRef } from "react";
import type { ChatSummary } from "./console-api";

type SoundChat = Pick<ChatSummary, "conversationKey" | "status" | "runSequence" | "canContinue" | "stopRequested" | "updatedAt">;
export type ChatSound = "completed" | "waiting";
type Note = { at: number; hz: number; length: number; level: number };

// Bell partials: frequency ratio, relative level, share of the note length.
const PARTIALS = [[1, 1, 1], [2, 0.18, 0.5], [3.01, 0.06, 0.3]] as const;
const SOUNDS: Record<ChatSound, readonly Note[]> = {
  // E6 settles a major third down onto C6.
  completed: [{ at: 0, hz: 1318.51, length: 0.35, level: 0.08 }, { at: 0.13, hz: 1046.5, length: 0.8, level: 0.1 }],
  // Two D6 taps asking for a reply.
  waiting: [{ at: 0, hz: 1174.66, length: 0.25, level: 0.1 }, { at: 0.14, hz: 1174.66, length: 0.45, level: 0.1 }]
};
// When one update brings both, the sound that needs a reply wins.
const PRIORITY: readonly ChatSound[] = ["waiting", "completed"];
// Within one run, status only moves forward; a status repair keeps the row's update time.
const STATUS_ORDER: Record<SoundChat["status"], number> = { queued: 0, running: 1, waiting: 2, done: 3, failed: 3, stopped: 3 };
type RowVersion = { updatedAt: number; runSequence: number; order: number };

function olderThan(row: RowVersion, newest: RowVersion | undefined) {
  if (newest === undefined) return false;
  if (row.updatedAt !== newest.updatedAt) return row.updatedAt < newest.updatedAt;
  return row.runSequence < newest.runSequence || (row.runSequence === newest.runSequence && row.order < newest.order);
}

export class ChatSoundTracker {
  private previous = new Map<string, Pick<SoundChat, "status" | "runSequence">>();
  private settledSequences = new Map<string, number>();
  private waitedSequences = new Map<string, number>();
  private newestRows = new Map<string, RowVersion>();

  observe(chats: readonly SoundChat[]): Record<ChatSound, string[]> {
    const heard: Record<ChatSound, string[]> = { completed: [], waiting: [] };
    const next = new Map<string, Pick<SoundChat, "status" | "runSequence">>();
    for (const chat of chats) {
      const id = chat.conversationKey.replace(/^console:/, "");
      const previous = this.previous.get(chat.conversationKey);
      // A row older than one already seen comes from a cached list: keep the newer state.
      const row = { updatedAt: Date.parse(chat.updatedAt), runSequence: chat.runSequence, order: STATUS_ORDER[chat.status] };
      if (olderThan(row, this.newestRows.get(chat.conversationKey))) {
        if (previous !== undefined) next.set(chat.conversationKey, previous);
        continue;
      }
      if (!Number.isNaN(row.updatedAt)) this.newestRows.set(chat.conversationKey, row);
      next.set(chat.conversationKey, { status: chat.status, runSequence: chat.runSequence });
      const fresh = chat.canContinue && !chat.stopRequested && previous !== undefined && chat.runSequence >= previous.runSequence;
      if (fresh && chat.status === "done"
        && chat.runSequence > (this.settledSequences.get(chat.conversationKey) ?? -1)) {
        heard.completed.push(id);
      }
      // A wait counts if this tab saw the run go to waiting, or the whole turn began between refreshes.
      const newTurn = fresh && chat.runSequence > previous.runSequence
        && chat.runSequence > Math.max(this.waitedSequences.get(chat.conversationKey) ?? -1,
          this.settledSequences.get(chat.conversationKey) ?? -1);
      if (fresh && chat.status === "waiting"
        && (previous.status === "running" || previous.status === "queued" || newTurn)) {
        heard.waiting.push(id);
      }
      if (chat.status === "waiting") {
        this.waitedSequences.set(chat.conversationKey, Math.max(chat.runSequence,
          this.waitedSequences.get(chat.conversationKey) ?? -1));
      }
      if (chat.status === "done" || chat.status === "failed" || chat.status === "stopped") {
        this.settledSequences.set(chat.conversationKey, Math.max(chat.runSequence,
          this.settledSequences.get(chat.conversationKey) ?? -1));
      }
    }
    this.previous = next;
    return heard;
  }
}

function schedule(context: AudioContext, sound: ChatSound) {
  const start = context.currentTime;
  for (const note of SOUNDS[sound]) {
    for (const [ratio, level, share] of PARTIALS) {
      const oscillator = context.createOscillator();
      const gain = context.createGain();
      const at = start + note.at;
      const end = at + note.length * share;
      oscillator.type = "sine";
      oscillator.frequency.setValueAtTime(note.hz * ratio, at);
      gain.gain.setValueAtTime(0.0001, at);
      gain.gain.exponentialRampToValueAtTime(note.level * level, at + 0.006);
      gain.gain.exponentialRampToValueAtTime(0.0001, end);
      oscillator.connect(gain);
      gain.connect(context.destination);
      oscillator.onended = () => { oscillator.disconnect(); gain.disconnect(); };
      oscillator.start(at);
      oscillator.stop(end + 0.02);
    }
  }
}

export function createChatSounds(view: Window & Pick<typeof globalThis, "AudioContext">) {
  let context: AudioContext | undefined;
  let disposed = false;
  const arm = () => {
    try {
      if (disposed) return;
      context ??= new view.AudioContext();
      if (context.state !== "running") void context.resume().catch(() => undefined);
    } catch {}
  };
  view.document.addEventListener("pointerdown", arm, { passive: true });
  view.document.addEventListener("keydown", arm);
  return {
    play(sound: ChatSound, stillDue: () => boolean = () => true) {
      try {
        const current = context;
        if (disposed || current === undefined) return;
        if (current.state === "running") { schedule(current, sound); return; }
        // A context the browser suspended or interrupted since the last gesture resumes first.
        void current.resume().then(() => {
          if (!disposed && current.state === "running" && stillDue()) schedule(current, sound);
        }).catch(() => undefined);
      } catch {}
    },
    dispose() {
      disposed = true;
      view.document.removeEventListener("pointerdown", arm);
      view.document.removeEventListener("keydown", arm);
      try { void context?.close().catch(() => undefined); } catch {}
    }
  };
}

export function useChatSounds(
  chats: readonly SoundChat[],
  visibleSessionId: string | null,
  tenantKey: string,
  listFresh: boolean
) {
  const state = useRef<{ tenant: string; tracker: ChatSoundTracker; baselined: boolean } | null>(null);
  const sounds = useRef<ReturnType<typeof createChatSounds> | null>(null);
  const visible = useRef(visibleSessionId);
  visible.current = visibleSessionId;
  const timers = useRef(new Set<number>());

  useEffect(() => {
    sounds.current = createChatSounds(window);
    return () => {
      for (const timer of timers.current) window.clearTimeout(timer);
      timers.current.clear();
      sounds.current?.dispose();
      sounds.current = null;
    };
  }, []);

  useEffect(() => {
    if (state.current?.tenant !== tenantKey) {
      for (const timer of timers.current) window.clearTimeout(timer);
      timers.current.clear();
      state.current = { tenant: tenantKey, tracker: new ChatSoundTracker(), baselined: false };
    }
    const unattended = (id: string) => id !== visible.current
      || document.visibilityState !== "visible" || !document.hasFocus();
    const heard = state.current.tracker.observe(chats);
    // Cached lists and the first network list after them are history, not news.
    if (!state.current.baselined) { state.current.baselined = listFresh; return; }
    const due = () => PRIORITY.find(sound => heard[sound].some(unattended));
    if (due() === undefined) return;
    const timer = window.setTimeout(() => {
      timers.current.delete(timer);
      const sound = due();
      if (sound) sounds.current?.play(sound, () => heard[sound].some(unattended));
    }, 0);
    timers.current.add(timer);
  }, [chats, tenantKey, listFresh]);
}
