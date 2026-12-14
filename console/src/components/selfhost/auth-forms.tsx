"use client";

import { type FormEvent, type InputHTMLAttributes, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { PuffleLoading } from "@/components/puffle-loading";
import { PuffleMark } from "@/components/puffle-mark";
import { ActionButton } from "@/components/ui/action-button";
import { FormInput } from "@/components/ui/form-control";
import { Spinner } from "@/components/ui/spinner";
import { selfhostAuthRequest } from "@/lib/selfhost-auth-client";
import { safeReturnBackUrl } from "@/lib/selfhost-return-url";

type Mode = "sign-in" | "setup" | "register" | "sign-up";
type SetupState = "checking" | "needed" | "complete" | "error";

function Field({ label, ...props }: { label: string } & InputHTMLAttributes<HTMLInputElement>) {
  return <label className="flex flex-col gap-1.5 text-action"><span>{label}</span><FormInput {...props} /></label>;
}

function AuthForm({ mode, invitation = "", returnBackUrl = "/" }: { mode: Mode; invitation?: string; returnBackUrl?: string }) {
  const router = useRouter();
  const [setup, setSetup] = useState<SetupState>("checking");
  const [retry, setRetry] = useState(0);
  const [name, setName] = useState("");
  const [organizationName, setOrganizationName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [setupToken, setSetupToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    setSetup("checking");
    void fetch("/api/auth/self-host/config", { cache: "no-store", credentials: "same-origin" })
      .then(async response => {
        if (!response.ok) throw new Error("configuration_unavailable");
        const body = await response.json() as { setup?: unknown };
        if (typeof body.setup !== "boolean") throw new Error("configuration_unavailable");
        if (live) setSetup(body.setup ? "needed" : "complete");
      }).catch(() => { if (live) setSetup("error"); });
    return () => { live = false; };
  }, [retry]);

  useEffect(() => {
    if (setup === "needed" && mode !== "setup") router.replace("/self-host/setup");
    if (setup === "complete" && mode === "setup") router.replace("/sign-in");
  }, [setup, mode, router]);

  const title = mode === "setup" ? "Set up Puffle" : mode === "register" ? "Accept your invitation" : "Sign in";
  const ready = mode !== "sign-up" && (mode === "setup" ? setup === "needed" : setup === "complete") &&
    (mode !== "register" || (invitation.length > 0 && invitation.length <= 512));

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!ready || busy) return;
    setBusy(true);
    setError(null);
    try {
      if (mode === "setup") {
        await selfhostAuthRequest("self-host/setup", { name, email, password, organizationName }, { "x-puffle-setup-token": setupToken });
      } else if (mode === "register") {
        await selfhostAuthRequest("self-host/register", { name, email, password, invitation });
      } else {
        await selfhostAuthRequest("sign-in/email", { email, password });
      }
      setPassword("");
      setSetupToken("");
      window.location.assign(safeReturnBackUrl(returnBackUrl));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "That did not work. Try again.");
      setBusy(false);
    }
  }

  return (
    <main className="min-h-screen w-full bg-background flex items-center justify-center px-6 py-12 text-puffle">
      <section aria-labelledby="selfhost-auth-title" className="w-full max-w-[400px] flex flex-col gap-5">
        <PuffleMark aria-hidden="true" className="size-10 self-center" />
        <h1 className="text-display text-center" id="selfhost-auth-title">{title}</h1>
        <p className="text-body text-puffle-muted text-center">
          {mode === "setup" ? "Create the owner account and the only workspace for this installation."
            : mode === "register" ? "Use the email address on your invitation. Existing accounts must use their current password."
              : "Accounts on this installation are created by invitation."}
        </p>
        {setup === "checking" && <PuffleLoading label="Checking this installation..." size="sm" />}
        {setup === "error" && <div className="flex flex-col gap-3">
          <p className="text-body text-destructive" role="alert">Could not reach authentication. Check the installation and try again.</p>
          <ActionButton onClick={() => setRetry(value => value + 1)} type="button">Try again</ActionButton>
        </div>}
        {ready && <form className="flex flex-col gap-4" onSubmit={event => { void submit(event); }}>
          {mode !== "sign-in" && <Field autoComplete="name" disabled={busy} label="Full name" maxLength={100} onChange={event => setName(event.target.value)} required value={name} />}
          {mode === "setup" && <>
            <Field disabled={busy} label="Workspace name" maxLength={100} onChange={event => setOrganizationName(event.target.value)} required value={organizationName} />
            <Field autoComplete="off" disabled={busy} label="Administrator setup token" minLength={32} maxLength={512} onChange={event => setSetupToken(event.target.value)} required type="password" value={setupToken} />
            <p className="text-caption text-puffle-muted">Use the PUFFLE_SETUP_TOKEN configured by the installation operator. It is not your account password.</p>
          </>}
          <Field autoComplete="email" disabled={busy} label="Email" maxLength={254} onChange={event => setEmail(event.target.value)} required type="email" value={email} />
          <Field autoComplete={mode === "setup" ? "new-password" : "current-password"} disabled={busy} label="Password" minLength={mode === "sign-in" ? undefined : 8} maxLength={128} onChange={event => setPassword(event.target.value)} required type="password" value={password} />
          {error && <p className="text-body text-destructive" role="alert">{error}</p>}
          <ActionButton aria-busy={busy} disabled={busy} type="submit" variant="primary">
            {busy && <Spinner aria-hidden="true" className="size-3.5" />}
            {busy ? "Working..." : mode === "setup" ? "Create workspace" : mode === "register" ? "Join workspace" : "Sign in"}
          </ActionButton>
        </form>}
        {setup === "complete" && (mode === "sign-up" || (mode === "register" && !ready)) &&
          <p className="text-body text-puffle-muted text-center">Ask your administrator for an invitation link to join this installation.</p>}
        {mode !== "sign-in" && <a className="text-body text-center underline" href="/sign-in">Back to sign in</a>}
      </section>
    </main>
  );
}

export function SelfhostSignIn({ returnBackUrl }: { returnBackUrl: string }) { return <AuthForm mode="sign-in" returnBackUrl={returnBackUrl} />; }
export function SelfhostSignUp() { return <AuthForm mode="sign-up" />; }
export function SelfhostSetup() { return <AuthForm mode="setup" />; }
export function SelfhostRegister({ invitation }: { invitation: string }) { return <AuthForm mode="register" invitation={invitation} />; }
