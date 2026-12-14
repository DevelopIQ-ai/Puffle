"use client";

import { useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Modal } from "@/components/ui/modal";

const GOOGLE_DATA = new Map<string, { name: string; access: string }>([
  ["gmail-composio", { name: "Gmail",
    access: "Puffle can search and read messages, threads, and attachments, manage drafts, and send emails or replies for your tasks." }],
  ["google-drive-composio", { name: "Google Drive",
    access: "Puffle can search and read files, download or export them, and create, edit, move, share or delete files you have permission to change." }],
  ["google-calendar-composio", { name: "Google Calendar",
    access: "Puffle can read calendars and availability, and create, edit or delete events on calendars you can write to." }],
]);

/** Consent is for one user-initiated sign-in, never inferred from opening or dismissing a card. */
export function useGoogleConnectionConsent(integration: string | null | undefined) {
  const data = integration ? GOOGLE_DATA.get(integration) : undefined;
  const pending = useRef<{ integration: string | null | undefined; action: () => void; onCancel?: () => void } | null>(null);
  const [open, setOpen] = useState(false);
  // Closing without agreeing tells the caller, so a sign-in it started for the
  // person can step back instead of waiting forever.
  const cancel = () => { const declined = pending.current; pending.current = null; setOpen(false); declined?.onCancel?.(); };

  const agree = () => {
    const next = pending.current;
    pending.current = null;
    setOpen(false);
    if (next && next.integration === integration) next.action();
  };
  const terms = data && (
    <div className="space-y-3 text-body text-puffle-muted">
      {integration?.endsWith("-composio") && <p>Google sign-in is provided by Composio. Google's consent screen shows Composio, which stores your authorization and processes Google content when Puffle runs a task.</p>}
      <p>Relevant content is processed by Puffle and the AI provider serving your task. Hosting, storage, and monitoring providers may also process it. Copies and summaries can remain in chats, workflow records, memory, and task files.</p>
      <p>Product monitoring may capture model inputs, outputs, tool results, and visible chat text in session recordings to investigate errors and maintain the features you use. This can include Google content. It does not give staff unrestricted permission to read it.</p>
      <p>Puffle does not use Google data to train models, sell it, or use it for advertising. The Google Limited Use restrictions in our policy apply to our service providers too.</p>
      <p>Originals stay in Google unless you authorize changes. Content you send or place in a shared chat, workspace, or service is visible to its recipients. Disconnecting stops future access through that connection but does not erase retained copies.</p>
      <p>Read our <a className="underline" href="https://puffle.ai/privacy#google-integrations" target="_blank" rel="noopener noreferrer">privacy policy</a> and <a className="underline" href="https://puffle.ai/docs/data-and-access#request-deletion-of-google-data" target="_blank" rel="noopener noreferrer">data deletion instructions</a>.</p>
    </div>
  );

  return {
    /** Whether the consent is waiting for an answer. */
    open,
    request(action: () => void, onCancel?: () => void) {
      if (!data) { action(); return; }
      pending.current = { integration, action, onCancel };
      setOpen(true);
    },
    /**
     * The same consent as page content, for a caller that is already inside a
     * modal: a second dialog on top would sit behind it and trap the clicks.
     */
    inline: data && open && (
      <div className="flex flex-col gap-3">
        <p className="text-item-title text-puffle">How Puffle uses your {data.name} data</p>
        <p className="text-body text-puffle-muted">{data.access}</p>
        {terms}
        <div className="flex flex-wrap justify-end gap-2 pt-1">
          <button type="button" className="button" onClick={cancel}>Cancel</button>
          <button type="button" className="button primary" onClick={agree}>Agree and continue to Google</button>
        </div>
      </div>
    ),
    dialog: data && open && <Modal
      className="max-h-[85dvh] overflow-y-auto sm:max-w-lg"
      description={data.access}
      layout="stack"
      onClose={cancel}
      title={`How Puffle uses your ${data.name} data`}
    >
        {terms}
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="outline" onClick={cancel}>Cancel</Button>
          <Button onClick={agree}>Agree and continue to Google</Button>
        </div>
    </Modal>
  };
}
