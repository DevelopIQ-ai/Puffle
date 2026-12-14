"use client";

import { useState } from "react";
import { PuffleLoading } from "@/components/puffle-loading";
import { PuffleMark } from "@/components/puffle-mark";
import { ActionButton } from "@/components/ui/action-button";
import { refreshSelfhostSession, requestSelfhostEmailVerification, useSelfhostSession } from "@/lib/selfhost-auth-client";

export function SelfhostEmailVerification({ failedProof = false }: { failedProof?: boolean }) {
  const { data, error, isPending } = useSelfhostSession();
  const key = data ? `${data.session.id}:${data.user.id}:${data.user.email}` : "";
  const [delivery, setDelivery] = useState<{ key: string; status: "sending" | "sent" | "error"; message?: string } | null>(null);
  const current = delivery?.key === key ? delivery : null;

  async function send() {
    if (!data || current?.status === "sending") return;
    setDelivery({ key, status: "sending" });
    try {
      await requestSelfhostEmailVerification(data.user.id, data.user.email);
      setDelivery(value => value?.key === key ? { key, status: "sent" } : value);
    } catch (cause) {
      setDelivery(value => value?.key === key ? { key, status: "error", message: cause instanceof Error ? cause.message : "Could not send verification email. Try again." } : value);
    }
  }

  return <main className="min-h-screen w-full bg-background flex items-center justify-center px-6 py-12 text-puffle">
    <section className="w-full max-w-[400px] flex flex-col gap-5" aria-labelledby="email-verification-title">
      <PuffleMark aria-hidden="true" className="size-10 self-center" />
      <h1 id="email-verification-title" className="text-display text-center">Account email</h1>
      {error !== null ? <>
        <p className="text-body text-destructive" role="alert">Could not verify your session. Check your connection and try again.</p>
        <ActionButton disabled={isPending} onClick={() => { void refreshSelfhostSession(); }} type="button">Retry</ActionButton>
      </> : isPending ? <PuffleLoading label="Checking your account..." size="sm" />
        : !data ? <>
          <p className="text-body">Sign in to check your account email. Verifying a link does not sign you in.</p>
          <a className="text-body underline" href="/sign-in?returnBackUrl=%2Fself-host%2Fverify-email">Sign in</a>
        </> : data.user.emailVerified ? <p className="text-body" role="status">Your email is verified. Slack can match this account using {data.user.email}.</p>
          : <>
            <p className="text-body">Verify {data.user.email} to let Slack match this account. An invitation alone does not prove email ownership.</p>
            {failedProof && <p className="text-body text-destructive" role="alert">That verification link is invalid or expired. Request a new email below.</p>}
            <p className="text-caption text-puffle-muted">Authentication email must be configured by your administrator. Email/password sign-in works without it.</p>
            {current?.status === "sent" && <p className="text-body" role="status">Verification email sent. Open the link in your mailbox within 15 minutes.</p>}
            {current?.status === "error" && <p className="text-body text-destructive" role="alert">{current.message}</p>}
            <ActionButton disabled={current?.status === "sending"} onClick={() => { void send(); }} type="button" variant="primary">
              {current?.status === "sending" ? "Sending..." : "Send verification email"}
            </ActionButton>
            <ActionButton onClick={() => { void refreshSelfhostSession(); }} type="button">Check verification status</ActionButton>
          </>}
      <a className="text-body underline" href="/">Back to workspace</a>
    </section>
  </main>;
}
