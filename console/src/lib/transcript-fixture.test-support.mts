// @ts-nocheck
import { mock } from "node:test";
import React from "react";
import { JSDOM } from "jsdom";
import { installTranscriptDom } from "./transcript-dom.test-support.mts";

/**
 * Renders the real transcript, activity and message components in JSDOM with
 * the same history projection as the browser transcript harness. Only the
 * stick-to-bottom scroller is a stand-in, since JSDOM has no layout.
 */
export async function loadTranscriptFixture() {
  const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost", pretendToBeVisual: true });
  dom.window.PointerEvent ??= class PointerEvent extends dom.window.MouseEvent {};
  dom.window.HTMLElement.prototype.scrollIntoView = () => undefined;
  // Reduced motion draws a streamed reply's text as it arrives. These tests read
  // the reply, not its pacing, which the browser suite covers.
  dom.window.matchMedia ??= (query: string) => ({ matches: query.includes("prefers-reduced-motion: reduce"), media: query, onchange: null,
    addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false });
  const clipboard: string[] = [];
  Object.assign(globalThis, {
    requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
    cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    matchMedia: dom.window.matchMedia,
    document: dom.window.document,
    DocumentFragment: dom.window.DocumentFragment,
    Element: dom.window.Element,
    Event: dom.window.Event,
    HTMLElement: dom.window.HTMLElement,
    IntersectionObserver: class IntersectionObserver { disconnect() {} observe() {} unobserve() {} takeRecords() { return []; } },
    IS_REACT_ACT_ENVIRONMENT: true,
    MutationObserver: dom.window.MutationObserver,
    Node: dom.window.Node,
    NodeFilter: dom.window.NodeFilter,
    SVGElement: dom.window.SVGElement,
    window: dom.window
  });
  installTranscriptDom(dom.window);
  // The row virtualizer keeps a row invisible until it has a measured size.
  dom.window.HTMLElement.prototype.getBoundingClientRect = function () {
    return new dom.window.DOMRectReadOnly(0, 0, 800, 40);
  };
  Object.defineProperty(dom.window.navigator, "clipboard", { configurable: true,
    value: { writeText: async (text: string) => { clipboard.push(text); }, readText: async () => clipboard.at(-1) ?? "" } });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: dom.window.navigator });

  const scrollElement = dom.window.document.createElement("div");
  function StickToBottom({ children, initial, resize, ...props }) {
    return React.createElement("div", props, children);
  }
  StickToBottom.Content = function Content({ children, scrollClassName, ...props }) {
    return React.createElement("div", props, children);
  };
  mock.module("use-stick-to-bottom", {
    exports: {
      StickToBottom,
      useStickToBottomContext: () => ({
        isAtBottom: true,
        scrollRef: { current: scrollElement },
        contentRef: { current: null },
        state: { set scrollTop(value) { scrollElement.scrollTop = value; }, isAtBottom: true },
        stopScroll: () => undefined,
        scrollToBottom: async () => true
      })
    }
  });

  const library = await import("@testing-library/react");
  const { Transcript } = await import("../components/console/transcript.tsx");
  const { hasPartialStreamPrefix, projectMessages, runningTurnSequence, turnSeconds } = await import("./eve-chat.ts");
  const { composeRecoveredTranscript } = await import("./transcript-recovery.ts");
  const { identifyTranscriptMessages, projectHistoricalTranscriptTurns } = await import("./historical-transcript.ts");
  const { subagentCalls } = await import("./subagent-activity.ts");

  /** The browser harness's history projection, as Transcript props. */
  function transcriptProps(chat: string, body) {
    const history = body.turns ? projectHistoricalTranscriptTurns(chat, body.turns)
      : identifyTranscriptMessages(chat, body.events ?? [], body.messages.length === 0 && body.events ? projectMessages(body.events) : body.messages);
    const live = identifyTranscriptMessages(chat, body.events ?? [], body.liveMessages ?? []);
    return {
      key: chat, sessionId: chat, canConnect: true, getToken: async () => "test-token", onQuote: () => undefined,
      onInputResponses: async () => undefined,
      messages: composeRecoveredTranscript(history, live, body.pendingMessages ?? []),
      partialResponse: hasPartialStreamPrefix(body.events ?? []),
      historyStatus: body.historyStatus, running: body.running ?? false, stopping: body.stopping,
      activeTurnSequence: runningTurnSequence(body.events ?? []), runs: body.runs ?? [],
      seconds: turnSeconds(body.events ?? []), origin: body.origin, automationRunAt: body.automationRunAt,
      subagentCalls: subagentCalls(body.events ?? [])
    };
  }

  /**
   * Opens a chat from a history response. `refresh` applies a new response to
   * the mounted transcript, like the harness's Refresh history button, and
   * `reload` mounts a fresh one, like a page reload.
   */
  async function openChat(chat: string, body) {
    const view = library.render(React.createElement(Transcript, transcriptProps(chat, body)));
    await settle();
    const chatView = {
      log: () => library.screen.getByRole("log"),
      refresh: async (next) => {
        view.rerender(React.createElement(Transcript, transcriptProps(chat, next)));
        await settle();
      },
      reload: async (next) => { view.unmount(); Object.assign(chatView, await openChat(chat, next)); }
    };
    return chatView;
  }
  /**
   * Lets row measurement finish, so the virtualizer shows its rows. Virtua
   * measures in an animation frame (patches/virtua+0.54.0.patch), and the
   * transcript reports its settled render in one, so each round waits a frame.
   * A chat opening on an image with no remembered box stays hidden for up to a
   * second, so the wait is bounded by time rather than by a count of frames.
   */
  const settle = async () => {
    const started = Date.now();
    for (;;) {
      await library.act(async () => { await new Promise(resolve => requestAnimationFrame(() => setTimeout(resolve, 0))); });
      if (!document.querySelector('[data-transcript-window] [style*="visibility: hidden"]')) return;
      if (Date.now() - started > 5_000) return;
    }
  };

  /** The turn's work disclosure button, as the browser suite located it. */
  const workTrigger = (root: ParentNode = document) => root.querySelector("[data-turn-activity] > div:first-child > button") as HTMLButtonElement;
  /** Expands the work disclosure if it is closed and returns its region. */
  async function openWork(root: ParentNode = document) {
    const trigger = workTrigger(root);
    if (trigger.getAttribute("aria-expanded") !== "true") library.fireEvent.click(trigger);
    return await library.screen.findByRole("region", { name: "Agent work" });
  }

  /**
   * Elements whose whole text is `text`, like Playwright's exact getByText:
   * streamed words split one sentence across several spans.
   */
  function textElements(text: string, root: ParentNode = document.body) {
    const normalize = (value: string) => value.replace(/\s+/gu, " ").trim();
    return [...root.querySelectorAll("*")].filter(element => normalize(element.textContent ?? "") === text
      && ![...element.children].some(child => normalize(child.textContent ?? "") === text));
  }

  return { dom, clipboard, library, Transcript, openChat, workTrigger, openWork, textElements };
}
