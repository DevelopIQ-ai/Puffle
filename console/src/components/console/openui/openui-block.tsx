"use client";

import { Component, memo, useCallback, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { MessageResponse } from "@/components/ai-elements/message";
import { OpenUiAnsweredProvider, useOpenUiSend } from "./openui-send";
import { puffleOpenUiLibrary } from "./library";
import { Renderer, type ActionEvent } from "./runtime";

/** One interface block; falls back to its source if it draws nothing or throws. */
function OpenUiBlock({ source, streaming, answered }: { source: string; streaming: boolean; answered: boolean }) {
  const send = useOpenUiSend();
  // The latest parse result, tied to the source it came from.
  const [parsed, setParsed] = useState<{ source: string; drawn: boolean } | null>(null);
  const onAction = useCallback((event: ActionEvent) => {
    if (event.type === "open_url") {
      const url = httpsUrl(event.params.url);
      if (url !== null) window.open(url, "_blank", "noopener,noreferrer");
      return;
    }
    if (event.type === "continue_conversation" && send !== undefined) {
      const context = typeof event.params.context === "string" ? event.params.context : "";
      const text = [event.humanFriendlyMessage, context].map((line) => line.trim()).filter(Boolean).join("\n\n");
      // A reply button does not wait on its send.
      if (text.length > 0) void send(text).catch(() => undefined);
    }
  }, [send]);
  // A finished block that shows nothing, such as one whose parts were all dropped, falls back too.
  const box = useRef<HTMLDivElement>(null);
  const [blank, setBlank] = useState<string | null>(null);
  useLayoutEffect(() => {
    const element = box.current;
    if (streaming || element === null) return;
    if ((element.textContent ?? "").trim() === "" && element.querySelector("img,svg,table,input,button") === null) setBlank(source);
  });
  const fallback = <MessageResponse>{`\`\`\`\n${source}\n\`\`\``}</MessageResponse>;
  if (!streaming && (blank === source || (parsed?.source === source && !parsed.drawn))) return fallback;
  return (
    <BlockBoundary fallback={fallback}>
      <OpenUiAnsweredProvider value={answered}>
      <div className="min-w-0" ref={box}>
        <Renderer
          isStreaming={streaming}
          library={puffleOpenUiLibrary}
          onAction={onAction}
          onParseResult={(result) => setParsed({ source, drawn: result?.root !== null && result?.root !== undefined })}
          publishObservability={false}
          response={source}
        />
      </div>
      </OpenUiAnsweredProvider>
    </BlockBoundary>
  );
}

export default memo(OpenUiBlock);

/** Only an absolute https link may leave the console. */
function httpsUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" ? url.toString() : null;
  } catch {
    return null;
  }
}

class BlockBoundary extends Component<{ children: ReactNode; fallback: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: Error) {
    console.warn("[openui] interface block failed to render", error);
  }

  render() {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}
