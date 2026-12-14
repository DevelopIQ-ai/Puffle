"use client";

import { Component, type ErrorInfo, type ReactNode } from "react";
import { reportBrowserCrash } from "../../lib/browser-crash-report";
import { ChatDiagnostics } from "../../lib/chat-diagnostics";
import { consoleReplay } from "../../lib/session-replay";
import { ChatDiagnosticsContext } from "./chat-diagnostics";

interface ConsoleErrorBoundaryProps {
  readonly children: ReactNode;
  readonly chatId?: string;
}

interface ConsoleErrorBoundaryState {
  readonly hasError: boolean;
}

/** React can hand update-depth failures to Eve before an error boundary sees them. */
export function isReactUpdateDepthError(error: Error): boolean {
  return error.message.includes("Minified React error #185")
    || error.message.includes("Maximum update depth exceeded");
}

/** Keeps a broken chat render from escaping into Eve's active send. */
export class ConsoleErrorBoundary extends Component<ConsoleErrorBoundaryProps, ConsoleErrorBoundaryState> {
  state: ConsoleErrorBoundaryState = { hasError: false };
  private readonly diagnostics = new ChatDiagnostics();

  static getDerivedStateFromError(): ConsoleErrorBoundaryState {
    return { hasError: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    if (this.diagnostics.snapshot().chat_id === undefined) this.diagnostics.identify(this.props.chatId);
    reportBrowserCrash(this.diagnostics.snapshot().chat_id);
    consoleReplay.captureException(error, {
      ...this.diagnostics.snapshot(),
      react_component_stack: info.componentStack?.slice(0, 16_000),
      crash_source: "react_error_boundary"
    });
    // React owns this stack. Keep it in the browser diagnostics instead of
    // letting Eve mistake the rendering exception for a delivery failure.
    console.error("Console Chat render failed", error, info.componentStack);
  }

  private readonly reload = (): void => {
    window.location.reload();
  };

  render(): ReactNode {
    if (!this.state.hasError) return (
      <ChatDiagnosticsContext.Provider value={this.diagnostics}>
        {this.props.children}
      </ChatDiagnosticsContext.Provider>
    );
    return (
      <div className="workspace bare">
        <main aria-label="Chat workspace" className="main">
          <div className="layout">
            <div className="content">
              <div className="console-error-card" role="alert">
                <p className="console-error-title">The chat view hit a display error.</p>
                <button className="button primary" onClick={this.reload} type="button">Reload chat</button>
              </div>
            </div>
          </div>
        </main>
      </div>
    );
  }
}
