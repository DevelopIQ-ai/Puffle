"use client";

import { useEffect, useState, type RefObject } from "react";
import { CheckIcon, CopyIcon } from "@/components/ui/icons";
import { Button } from "@/components/ui/button";
import { Modal } from "@/components/ui/modal";
import { getReferral } from "@/lib/console-api";
import { peekQuery } from "@/lib/query-cache";

export function ReferralDialog({ onClose, returnFocusRef }: { onClose: () => void; returnFocusRef: RefObject<HTMLButtonElement | null> }) {
  const [referral, setReferral] = useState<Awaited<ReturnType<typeof getReferral>> | null>(() => peekQuery<Awaited<ReturnType<typeof getReferral>>>(["referral"]) ?? null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const link = referral === null ? "" : new URL(referral.path, window.location.origin).href;

  useEffect(() => {
    let disposed = false;
    getReferral().then((value) => { if (!disposed) { setReferral(value); setError(null); } })
      .catch(() => { if (!disposed) setError("Couldn't load your link."); });
    return () => { disposed = true; };
  }, [attempt]);

  async function copyLink() {
    try {
      await navigator.clipboard.writeText(link);
      setCopied(true);
      setError(null);
    } catch {
      setCopied(false);
      setError("Select the link to copy it manually.");
    }
  }

  return (
    <Modal
      className="gap-6 sm:max-w-[440px]"
      description="Get $10 in Puffle credits 14 days after they buy their first plan, for up to 5 friends."
      layout="stack"
      onClose={onClose}
      returnFocusRef={returnFocusRef}
      title="Refer a friend. Earn $10."
    >
        <div className="flex flex-col gap-2">
          <label htmlFor="referral-link" className="text-body font-medium text-puffle">Your referral link</label>
          <div className="flex items-center gap-1 rounded-lg border border-black/[0.08] bg-[var(--surface)] p-1 focus-within:border-black/[0.16] focus-within:shadow-[0_0_0_3px_rgb(0_0_0/4%)] dark:border-white/[0.08] dark:focus-within:border-white/[0.18] dark:focus-within:shadow-[0_0_0_3px_rgb(255_255_255/4%)]">
            <input
              aria-label="Referral link"
              id="referral-link"
              className="min-w-0 flex-1 bg-transparent px-2 text-body text-puffle outline-none"
              value={link}
              readOnly
              placeholder="Loading..."
              onFocus={(event) => event.currentTarget.select()}
            />
            <Button className="min-w-[84px] shrink-0" size="sm" disabled={referral === null} onClick={() => void copyLink()} aria-live="polite">
              {copied ? <CheckIcon aria-hidden="true" /> : <CopyIcon aria-hidden="true" />}
              {copied ? "Copied" : "Copy"}
            </Button>
          </div>
          {referral !== null && (
            <p className="text-body text-muted-foreground">
              {referral.reserved >= referral.limit
                ? `You've used all ${referral.limit} referral rewards.`
                : `${referral.limit - referral.reserved} of ${referral.limit} rewards left.`}
            </p>
          )}
          {error && <p role="alert" className="text-body text-[var(--danger)]">{error}</p>}
          {error && referral === null && <Button variant="outline" onClick={() => { setError(null); setAttempt((value) => value + 1); }}>Retry</Button>}
        </div>
    </Modal>
  );
}
