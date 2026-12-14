"use client";

import { createContext, useContext, useLayoutEffect } from "react";
import { ChatDiagnostics } from "../../lib/chat-diagnostics";

export const ChatDiagnosticsContext = createContext<ChatDiagnostics | null>(null);

/** Layout effects run on real production commits, without enabling the profiling React build. */
export function useChatDiagnostics(component: string, state: Parameters<ChatDiagnostics["commit"]>[1]) {
  const trace = useContext(ChatDiagnosticsContext);
  useLayoutEffect(() => {
    trace?.commit(component, state);
  });
  return trace;
}
