"use client";

import { ExternalLinkIcon, EyeIcon, EyeOffIcon, ShieldIcon } from "@/components/ui/icons";
import { useState, type ReactNode } from "react";
import { CopyIconButton, iconActionClassName } from "@/components/ui/copy-icon-button";
import { officialPlugin, type CredentialSetupStep } from "@/lib/official-plugins";
import { cn } from "@/lib/utils";

/**
 * The one line a connector wants read before anyone connects it, such as
 * Vercel's "one-click sign-in is coming". Shown on the plugin's page.
 */
export function ConnectionTokenGuidance({ integration }: { integration: string }) {
  const setup = officialPlugin(integration)?.tokenSetup;
  if (!setup?.note) return null;
  return <p className="text-body text-puffle-muted">
    {setup.note}{" "}
    <a className="text-puffle underline underline-offset-2" href={setup.href} target="_blank" rel="noopener noreferrer">{setup.label}</a>.
  </p>;
}

/** A provider's field name as a person reads it: "client id" becomes "Client ID". */
export function credentialFieldLabel(label: string): string {
  const fixed = label.replace(/\bid\b/gi, "ID").replace(/\bapi\b/gi, "API");
  return fixed.charAt(0).toUpperCase() + fixed.slice(1);
}

/** "Paste your client ID", keeping acronyms such as "API key" as they are. */
export function credentialFieldPlaceholder(label: string): string {
  const shown = credentialFieldLabel(label);
  const lowered = /^[A-Z][a-z]/.test(shown) ? shown.charAt(0).toLowerCase() + shown.slice(1) : shown;
  return `Paste your ${lowered}`;
}

function genericSteps(name: string, kind: "key" | "oauth_app"): CredentialSetupStep[] {
  return kind === "key"
    ? [
      { text: `Create an API key in ${name}'s settings.` },
      { text: "Copy the key and paste it below." }
    ]
    : [
      { text: "Copy this Redirect URL.", copyRedirectUrl: true },
      { text: `Create an OAuth app in ${name}'s developer settings and paste it as the Redirect URL.` },
      { text: "Copy the Client ID and Client secret and paste them below." }
    ];
}

/**
 * How to get the details a connector asks for, as numbered steps with the
 * provider's official page one click away. The same guide appears in Plugins
 * and in chat's secure credential form, so both read alike.
 */
export function CredentialSetupGuide({ integration, name, kind, redirectUrl }: {
  integration: string;
  name: string;
  kind: "key" | "oauth_app";
  /** Where the provider sends the person back to; needed for an app setup. */
  redirectUrl?: string;
}) {
  const plugin = officialPlugin(integration);
  const setup = kind === "key" ? plugin?.tokenSetup : plugin?.oauthAppSetup;
  const steps = setup?.steps ?? genericSteps(name, kind);
  return (
    <div className="flex flex-col gap-3">
      {setup?.note && <p className="text-body text-puffle-muted">{setup.note}</p>}
      <ol aria-label={`How to get your ${name} ${kind === "key" ? "key" : "app details"}`} className="flex flex-col gap-3">
        {steps.map((step, index) => (
          <SetupStep key={step.text} number={index + 1}>
            <p className="text-body text-puffle">
              {step.text}
              {step.badge && (
                <span className="ml-1.5 inline-flex h-[18px] translate-y-[-1px] items-center gap-1 rounded-[var(--puffle-radius-sm)] bg-amber-50 px-1.5 align-middle text-chip text-amber-700 dark:bg-amber-950/40 dark:text-amber-300">
                  <ShieldIcon aria-hidden className="size-3" />
                  {step.badge}
                </span>
              )}
            </p>
            {step.link && <SetupLink href={step.link.href} label={step.link.label} />}
            {step.copyRedirectUrl && redirectUrl && <CopyValue label="redirect URL" value={redirectUrl} />}
          </SetupStep>
        ))}
      </ol>
    </div>
  );
}

/** The provider's official page, opened in a new tab; its address shows on hover. */
function SetupLink({ href, label }: { href: string; label: string }) {
  return (
    <a
      aria-label={label}
      className="flex h-[34px] min-w-0 items-center justify-between gap-2 rounded-[var(--puffle-radius-md)] border border-[var(--puffle-border)] bg-[var(--puffle-surface)] px-3 text-body transition-colors hover:bg-[var(--puffle-chip)]"
      href={href}
      rel="noopener noreferrer"
      target="_blank"
      title={href}
    >
      <span className="truncate font-medium text-puffle">{label}</span>
      <ExternalLinkIcon aria-hidden className="size-3.5 shrink-0 text-puffle-muted" />
    </a>
  );
}

/**
 * One numbered step of a setup guide. Plugins, chat's credential form and
 * chat's agent setup card all number their steps with it, so they read alike.
 */
export function SetupStep({ number, children }: { number: number; children: ReactNode }) {
  return (
    <li className="flex gap-2.5">
      <span aria-hidden className="flex size-5 shrink-0 items-center justify-center rounded-full bg-[var(--puffle-chip)] text-chip text-puffle">
        {number}
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-2 pt-px">{children}</div>
    </li>
  );
}

/**
 * A value to paste into the provider, such as the redirect URL, with a copy
 * button. A `secret` value, such as an agent's private link, stays masked
 * until the person asks to see it; copying it never needs it shown.
 */
export function CopyValue({ value, label, secret = false }: {
  value: string;
  /** What is copied, as a person names it: "link", "redirect URL". */
  label: string;
  secret?: boolean;
}) {
  const [shown, setShown] = useState(!secret);
  // A secret someone asked to see is shown whole, wrapping if it must, so it
  // can be checked on any screen; anything else stays on one line.
  const whole = secret && shown;
  return (
    <div className="flex min-h-[34px] min-w-0 items-center gap-1 rounded-[var(--puffle-radius-md)] border border-[var(--puffle-border)] bg-[var(--puffle-chip)] pl-3 pr-1">
      <code
        className={cn("min-w-0 flex-1 select-text font-mono text-caption text-puffle", whole ? "break-all py-1.5" : "truncate", secret && "ph-mask")}
        data-private={secret || undefined}
        title={shown ? value : undefined}
      >
        {shown ? value : "••••••••••••••••••••"}
      </code>
      {secret && (
        <button
          aria-label={shown ? `Hide ${label}` : `Show ${label}`}
          aria-pressed={shown}
          className={iconActionClassName}
          onClick={() => setShown(show => !show)}
          title={shown ? `Hide ${label}` : `Show ${label}`}
          type="button"
        >
          {shown ? <EyeOffIcon aria-hidden /> : <EyeIcon aria-hidden />}
        </button>
      )}
      <CopyIconButton label={label} value={value} />
    </div>
  );
}
