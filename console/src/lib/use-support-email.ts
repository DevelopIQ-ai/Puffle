"use client";

import { useEffect, useState } from "react";
import { configuredSupportEmail, supportEmail, SUPPORT_EMAIL_PATH } from "./support-email";

const selfhost = typeof process !== "undefined" && process.env.NEXT_PUBLIC_PUFFLE_AUTH_PROVIDER === "selfhost";
let runtimeSupportEmail: Promise<string> | undefined;

function loadSupportEmail(): Promise<string> {
  runtimeSupportEmail ??= fetch(SUPPORT_EMAIL_PATH, { cache: "no-store" })
    .then(response => {
      if (!response.ok) throw new Error("support_email_unavailable");
      return response.json() as Promise<{ email?: unknown }>;
    })
    .then(body => configuredSupportEmail(body?.email) ?? supportEmail)
    .catch(() => { runtimeSupportEmail = undefined; return supportEmail; });
  return runtimeSupportEmail;
}

/** A shared self-host image reads the operator's address from the running server. */
export function useSupportEmail(): string {
  const [email, setEmail] = useState(supportEmail);
  useEffect(() => {
    if (!selfhost) return;
    let current = true;
    void loadSupportEmail().then(address => { if (current) setEmail(address); });
    return () => { current = false; };
  }, []);
  return email;
}
