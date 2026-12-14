"use client";

import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { RECORDED_DICTATION_TRANSCRIBE_MS, RecordedSpeechRecognition, recordedDictationAvailable } from "./recorded-dictation";

interface SpeechRecognition {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onstart: (() => void) | null;
  onend: (() => void) | null;
  onerror: ((event: { error: string }) => void) | null;
  onresult: ((event: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null;
  onspeech?: (() => void) | null;
  onlimit?: (() => void) | null;
  start: () => void;
  stop: () => void;
  abort: () => void;
}

type SpeechWindow = Window & {
  SpeechRecognition?: new () => SpeechRecognition;
  webkitSpeechRecognition?: new () => SpeechRecognition;
  puffleDictation?: NativeDictationBridge;
};

type NativeDictationEvent = {
  sessionId: string;
  type: "start" | "result" | "error" | "end";
  transcript?: string;
  error?: string;
};

interface NativeDictationBridge {
  start: (options: { sessionId: string; lang: string }) => Promise<void>;
  stop: (sessionId: string) => Promise<void>;
  abort: (sessionId: string) => Promise<void>;
  subscribe: (listener: (event: NativeDictationEvent) => void) => () => void;
}

class NativeSpeechRecognition implements SpeechRecognition {
  continuous = true;
  interimResults = true;
  lang = "";
  onstart: SpeechRecognition["onstart"] = null;
  onend: SpeechRecognition["onend"] = null;
  onerror: SpeechRecognition["onerror"] = null;
  onresult: SpeechRecognition["onresult"] = null;
  private sessionId: string | null = null;
  private unsubscribe: (() => void) | null = null;

  constructor(private bridge: NativeDictationBridge) {}

  private detach() {
    this.sessionId = null;
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  private fail(sessionId: string) {
    if (this.sessionId !== sessionId) return;
    this.onerror?.({ error: "native-unavailable" });
    this.abort();
  }

  start() {
    const sessionId = window.crypto.randomUUID();
    this.sessionId = sessionId;
    this.unsubscribe = this.bridge.subscribe((event) => {
      if (this.sessionId !== sessionId || event.sessionId !== sessionId) return;
      switch (event.type) {
        case "start":
          this.onstart?.();
          break;
        case "result":
          if (typeof event.transcript === "string") {
            this.onresult?.({ results: [[{ transcript: event.transcript }]] });
          }
          break;
        case "error":
          this.onerror?.({ error: event.error ?? "native-unavailable" });
          this.abort();
          break;
        case "end":
          this.detach();
          this.onend?.();
          break;
      }
    });
    void this.bridge.start({ sessionId, lang: this.lang }).catch(() => this.fail(sessionId));
  }

  stop() {
    const sessionId = this.sessionId;
    if (sessionId !== null) void this.bridge.stop(sessionId).catch(() => this.fail(sessionId));
  }

  abort() {
    const sessionId = this.sessionId;
    this.detach();
    if (sessionId !== null) void this.bridge.abort(sessionId).catch(() => undefined);
  }
}

function recognitionConstructor() {
  const browser = window as SpeechWindow;
  if (browser.puffleDictation !== undefined) {
    const bridge = browser.puffleDictation;
    return class extends NativeSpeechRecognition {
      constructor() { super(bridge); }
    };
  }
  const recorded = recordedDictationAvailable() ? RecordedSpeechRecognition : undefined;
  if (browserSpeechUnavailable() && recorded !== undefined) return recorded;
  return browser.SpeechRecognition ?? browser.webkitSpeechRecognition ?? recorded;
}

const BROWSER_SPEECH_UNAVAILABLE = "puffle:dictation-browser-speech-unavailable";
/** Browser speech errors that recording and transcribing with Puffle can get past. */
const RECORDED_FALLBACK_ERRORS = new Set(["network", "service-not-allowed", "language-not-supported"]);

function browserSpeechUnavailable(): boolean {
  try { return window.sessionStorage.getItem(BROWSER_SPEECH_UNAVAILABLE) === "1"; } catch { return false; }
}

function rememberBrowserSpeechUnavailable() {
  try { window.sessionStorage.setItem(BROWSER_SPEECH_UNAVAILABLE, "1"); } catch { /* Storage is off; fall back again next time. */ }
}

/** How long the mic stays open with nothing heard before it closes itself. */
export const DICTATION_IDLE_MS = 20_000;

function speechError(error: string, native: boolean): string {
  switch (error) {
    case "service-not-allowed":
      if (native) return "Apple's speech recognition is unavailable. Check your connection and speech recognition settings, then try again.";
      return "Microphone access was denied. Allow microphone access in your browser, then try again.";
    case "not-allowed":
      if (native) return "Microphone access was denied. Allow Puffle in System Settings > Privacy & Security > Microphone, then try again.";
      return "Microphone access was denied. Allow microphone access in your browser, then try again.";
    case "speech-not-allowed":
      return "Speech recognition access was denied. Allow Puffle in System Settings > Privacy & Security > Speech Recognition, then try again.";
    case "native-unavailable":
      return "Could not start Mac dictation. Check Puffle's microphone and speech recognition permissions, then restart the app and try again.";
    case "audio-capture":
      return "No microphone is available. Connect a microphone, then try again.";
    case "no-speech":
      return "No speech was heard. Click the mic to try again.";
    case "network":
      if (native) return "Could not reach Apple's speech service. Check your connection and try again.";
      return "Could not reach your browser's speech service. Check your connection and try again.";
    case "language-not-supported":
      if (native) return "Mac dictation is not available in this language.";
      return "Your browser does not support dictation in this language.";
    case "recording-next":
      return "Your browser could not turn that into text. Click the mic to try again and Puffle will record it instead.";
    case "transcription-unavailable":
      return "Voice dictation is not available right now. Type your message instead.";
    case "transcription-failed":
      return "Could not turn your recording into text. Check your connection and try again.";
    default:
      return "Voice dictation stopped. Your text is still here. Click the mic to try again.";
  }
}

export function useVoiceDictation({
  disabled,
  draftKey,
  textInput,
  textareaRef
}: {
  disabled: boolean;
  draftKey: string;
  textInput: { value: string; setInput: (value: string) => void };
  textareaRef: RefObject<Pick<HTMLTextAreaElement, "focus" | "selectionStart" | "selectionEnd" | "setSelectionRange"> | null>;
}) {
  const [supported, setSupported] = useState(false);
  const [status, setStatus] = useState<"idle" | "starting" | "listening" | "stopping">("idle");
  const [error, setError] = useState<string | null>(null);
  const recognition = useRef<SpeechRecognition | null>(null);
  const stopTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const idleTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const expectedText = useRef(textInput.value);
  const originalText = useRef<string | null>(null);
  const stopRequested = useRef(false);
  const latest = useRef({ disabled, textInput });
  latest.current = { disabled, textInput };

  const clearIdle = useCallback(() => {
    if (idleTimer.current !== null) clearTimeout(idleTimer.current);
    idleTimer.current = null;
  }, []);

  const release = useCallback(() => {
    const current = recognition.current;
    recognition.current = null;
    if (stopTimer.current !== null) clearTimeout(stopTimer.current);
    stopTimer.current = null;
    clearIdle();
    if (current !== null) {
      current.onstart = null;
      current.onend = null;
      current.onerror = null;
      current.onresult = null;
      if ("onspeech" in current) current.onspeech = null;
      if ("onlimit" in current) current.onlimit = null;
    }
    return current;
  }, [clearIdle]);

  const cancel = useCallback(() => {
    const current = release();
    if (current !== null) {
      try { current.abort(); } catch { /* Already ended. */ }
    }
    setStatus("idle");
  }, [release]);

  useEffect(() => {
    setSupported(window.isSecureContext !== false && recognitionConstructor() !== undefined);
    setStatus("idle");
    setError(null);
    return () => {
      const current = release();
      if (current !== null) {
        try { current.abort(); } catch { /* Already ended. */ }
      }
    };
  }, [draftKey, release]);

  useEffect(() => {
    // Typing while dictation is off has nothing to cancel. Cancelling anyway
    // queued a state update on every keystroke, which fast typing stacked past
    // React's nested update limit.
    if (recognition.current === null) return;
    if (disabled || textInput.value !== expectedText.current) cancel();
  }, [cancel, disabled, textInput.value]);

  const stop = useCallback(() => {
    const current = recognition.current;
    if (current === null) return;
    clearIdle();
    stopRequested.current = true;
    setStatus("stopping");
    try {
      current.stop();
      // Some speech services never send onend after a connection failure.
      const wait = current instanceof RecordedSpeechRecognition ? RECORDED_DICTATION_TRANSCRIBE_MS + 5000 : 5000;
      if (recognition.current === current) stopTimer.current = setTimeout(cancel, wait);
    } catch {
      cancel();
    }
  }, [cancel, clearIdle]);

  // Closes the mic once nothing has been heard for a while, keeping what was said.
  const armIdle = useCallback(() => {
    clearIdle();
    idleTimer.current = setTimeout(stop, DICTATION_IDLE_MS);
  }, [clearIdle, stop]);

  // Stops listening and puts the draft back the way it was before dictating.
  const discard = useCallback(() => {
    if (recognition.current === null) return;
    const text = originalText.current;
    cancel();
    if (text === null) return;
    expectedText.current = text;
    latest.current.textInput.setInput(text);
    textareaRef.current?.focus({ preventScroll: true });
  }, [cancel, textareaRef]);

  const begin = useCallback((Constructor: new () => SpeechRecognition, native: boolean, text: string, start: number, end: number) => {
    const input = textareaRef.current;
    const prefix = text.slice(0, start);
    const suffix = text.slice(end);
    let caret = start;
    let heard = false;
    expectedText.current = text;
    stopRequested.current = false;
    try {
      const current = new Constructor();
      recognition.current = current;
      current.continuous = true;
      current.interimResults = true;
      current.lang = navigator.language || document.documentElement.lang || "en-US";
      current.onstart = () => {
        setStatus("listening");
        armIdle();
      };
      if ("onspeech" in current) current.onspeech = armIdle;
      if ("onlimit" in current) current.onlimit = stop;
      current.onresult = ({ results }) => {
        if (latest.current.disabled || latest.current.textInput.value !== expectedText.current) {
          cancel();
          return;
        }
        const transcript = Array.from(results, (result) => result[0]?.transcript ?? "").join(" ").trim();
        if (transcript.length === 0) return;
        armIdle();
        heard = true;
        const before = prefix.length > 0 && !/\s$/.test(prefix) ? " " : "";
        const after = suffix.length > 0 && !/^[\s.,!?;:)]/.test(suffix) ? " " : "";
        expectedText.current = prefix + before + transcript + after + suffix;
        caret = prefix.length + before.length + transcript.length;
        latest.current.textInput.setInput(expectedText.current);
      };
      current.onerror = ({ error: code }) => {
        // The browser has the speech API but cannot reach a speech service
        // (Brave, some Chromium builds, blocked networks): record instead.
        if (!native && !(current instanceof RecordedSpeechRecognition) && RECORDED_FALLBACK_ERRORS.has(code) && recordedDictationAvailable()) {
          rememberBrowserSpeechUnavailable();
          // After Stop, the person is done talking, so the mic stays closed.
          if (!stopRequested.current && !latest.current.disabled) {
            const previous = release();
            try { previous?.abort(); } catch { /* Already ended. */ }
            // Until the browser heard something, the recording still replaces the selection.
            if (heard) begin(RecordedSpeechRecognition, false, expectedText.current, caret, caret);
            else begin(RecordedSpeechRecognition, false, text, start, end);
            return;
          }
          // Words already in the draft are kept; otherwise the next click records.
          if (!heard) setError(speechError("recording-next", native));
          cancel();
          return;
        }
        if (code !== "aborted") setError(speechError(code, native));
        cancel();
      };
      current.onend = () => {
        release();
        setStatus("idle");
        input?.focus({ preventScroll: true });
        input?.setSelectionRange(caret, caret);
      };
      setStatus("starting");
      current.start();
      // The mic button gives way to the dictation controls, so Enter and Escape keep a home.
      input?.focus({ preventScroll: true });
    } catch {
      cancel();
      setError("Could not start voice dictation. Check microphone access and try again.");
    }
  }, [armIdle, cancel, release, stop, textareaRef]);

  const toggle = useCallback(() => {
    if (recognition.current !== null) {
      stop();
      return;
    }
    if (latest.current.disabled) return;
    const Constructor = recognitionConstructor();
    if (Constructor === undefined) return;
    const native = (window as SpeechWindow).puffleDictation !== undefined;
    setError(null);
    const input = textareaRef.current;
    const text = latest.current.textInput.value;
    originalText.current = text;
    begin(Constructor, native, text, input?.selectionStart ?? text.length, input?.selectionEnd ?? text.length);
  }, [begin, stop, textareaRef]);

  return {
    active: status !== "idle",
    isActive: () => recognition.current !== null,
    supported,
    status,
    error,
    dismissError: () => setError(null),
    discard,
    toggle,
    stop
  };
}
