"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ErrorText, MicroText, MutedText } from "@/components/ui/typography";
import { ApiError, setWebhookSigning, type WebhookSignatureSender } from "@/lib/console-api";

export interface WebhookSigningState {
  agentId: string;
  signingRequired: boolean;
  onChanged: (signingRequired: boolean) => void;
}

/**
 * Requiring signed deliveries on an agent's trigger link. The secret is the
 * one the sending app signs with: it is posted once like any credential form,
 * sealed, and never shown again. The link stays the same.
 */
export function WebhookSigning({ agentId, signingRequired, onChanged }: WebhookSigningState) {
  const [secret, setSecret] = useState("");
  const [sender, setSender] = useState("auto");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const valid = /^[\x21-\x7e]{32,512}$/u.test(secret) && !(sender === "auto" && secret.startsWith("whsec_"));
  const submit = async (required: boolean) => {
    setBusy(true);
    setError(null);
    try {
      await setWebhookSigning(agentId, required
        ? { signingRequired: true, secret, ...(sender === "auto" ? {} : { scheme: sender as WebhookSignatureSender }) }
        : { signingRequired: false });
      setSecret("");
      onChanged(required);
    } catch (cause) {
      setError(cause instanceof ApiError && cause.status === 403
        ? "Only this agent's owner can change signing."
        : cause instanceof ApiError && cause.message === "webhook_signing_publication_pending"
          ? "Signing was saved, but its routing update is waiting. The sender should retry temporary failures; its next delivery will recover the route."
          : "Signing could not be changed. Check your connection and try again.");
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="flex flex-col gap-1.5">
      <MutedText>
        {signingRequired
          ? "Signed deliveries required. Deliveries without a valid signature are refused."
          : "Any delivery to this link starts the agent. Require signatures to accept only deliveries your sending app signs."}
      </MutedText>
      <div className="flex items-center gap-2">
        <select
          aria-label="Sending service"
          className="h-8 rounded-md border border-input bg-background px-2 text-body"
          onChange={(event) => setSender(event.target.value)}
          value={sender}
        >
          <option value="auto">Sender: automatic</option>
          <option value="github">GitHub</option>
          <option value="stripe">Stripe</option>
          <option value="linear">Linear</option>
          <option value="standard-webhooks">Standard Webhooks (Svix, Clerk)</option>
          <option value="puffle-hmac">Puffle signature</option>
        </select>
        <Input
          aria-label={signingRequired ? "New signing secret" : "Signing secret"}
          autoComplete="off"
          className="w-72"
          onChange={(event) => setSecret(event.target.value)}
          placeholder="The secret your sending app signs with"
          type="password"
          value={secret}
        />
        <Button type="button" disabled={busy || !valid} onClick={() => void submit(true)} size="sm" variant="outline">
          {signingRequired ? "Replace secret" : "Require signatures"}
        </Button>
        {signingRequired && (
          <Button type="button" disabled={busy} onClick={() => void submit(false)} size="sm" variant="ghost">
            Stop requiring
          </Button>
        )}
      </div>
      <MicroText>
        Choose GitHub, Stripe or Linear and paste that webhook&apos;s signing secret to accept only their signed events. Otherwise paste
        choose Standard Webhooks for a Svix or Clerk secret. A whsec_ prefix alone cannot distinguish Stripe from Standard Webhooks.
        Automatic uses any other secret of at least 32 characters for x-puffle-timestamp,
        x-puffle-delivery-id and x-puffle-signature (hex HMAC-SHA256 of the link&apos;s last path segment, timestamp, delivery id
        and raw body, joined with dots).
      </MicroText>
      {error && <ErrorText>{error}</ErrorText>}
    </div>
  );
}
