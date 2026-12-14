import type { RefObject } from "react";
import type { ComposerInputElement } from "./composer-input";

/** The shell owns this live draft only across remounts of the same chat. */
export interface ComposerHandoff {
  readonly draftKey: string;
  readonly text: string;
  readonly files: readonly File[];
  readonly quote: { id: number; text: string } | null;
  readonly notice?: string | null;
  readonly input?: ComposerInputElement | null;
  /** Release old selection ids after the replacement has adopted their Files. */
  readonly releaseFiles?: () => void;
  selection?: {
    start: number;
    end: number;
    direction: "forward" | "backward" | "none";
    scrollTop: number;
  };
}

/** Finish an IME word before replacing its input, then retain the live caret. */
export async function prepareComposerHandoff(
  handoff: RefObject<ComposerHandoff | null>,
  signal: AbortSignal
): Promise<void> {
  const input = handoff.current?.input
    ?? document.querySelector<ComposerInputElement>('[data-testid="chat-composer"]:focus');
  if (input === null) return;
  const wait = (element: HTMLElement, events: string[]) => new Promise<void>((resolve) => {
    const finish = (event?: Event) => {
      if (event?.type === "blur") delete input.dataset.composing;
      for (const name of events) element.removeEventListener(name, finish);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    for (const name of events) element.addEventListener(name, finish);
    signal.addEventListener("abort", finish, { once: true });
    if (signal.aborted) finish();
  });
  const afterInput = () => new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    // Let the final native input and submitted-draft update commit without
    // requiring a visible paint. A background tab may suspend animation frames.
    const timer = setTimeout(finish, 0);
    signal.addEventListener("abort", finish, { once: true });
    if (signal.aborted) finish();
  });
  const form = input.form;
  while (!signal.aborted) {
    if (input.dataset.composing === "true") await wait(input, ["compositionend", "blur"]);
    else if (form !== null && Number(form.dataset.pendingSubmissions) > 0) await wait(form, ["prompt-input:settled"]);
    else break;
    // Another word or Send may have started while the previous one settled.
    if (!signal.aborted) await afterInput();
  }
  if (signal.aborted || handoff.current === null) return;
  handoff.current = {
    ...handoff.current,
    text: input.value,
    selection: document.activeElement !== input ? undefined : {
      start: input.selectionStart,
      end: input.selectionEnd,
      direction: input.selectionDirection,
      scrollTop: input.scrollTop
    }
  };
}
