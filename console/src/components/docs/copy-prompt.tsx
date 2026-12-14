"use client";

import { useState } from "react";
import { ChatIcon, CheckIcon, CopyIcon } from "@/components/ui/icons";

export function CopyPrompt({ children }: { children: string }) {
  const [status, setStatus] = useState<"idle" | "copied" | "failed">("idle");
  async function copy() {
    try {
      await navigator.clipboard.writeText(children.trim());
      setStatus("copied");
    } catch {
      setStatus("failed");
    }
  }
  return (
    <div className="docs-prompt">
      <div className="docs-prompt-header">
        <span>
          <ChatIcon size={14} /> Try asking Puffle
        </span>
        <button onClick={copy} aria-label="Copy example prompt">
          {status === "copied" ? <CheckIcon size={14} /> : <CopyIcon size={14} />}
          {status === "copied" ? "Copied" : "Copy"}
        </button>
      </div>
      <p>{children}</p>
      <span className="sr-only" role="status">
        {status === "copied" ? "Prompt copied to clipboard" : ""}
      </span>
      {status === "failed" && (
        <small role="status">
          Copy isn’t available in this browser. Select the prompt text and copy
          it manually.
        </small>
      )}
    </div>
  );
}
