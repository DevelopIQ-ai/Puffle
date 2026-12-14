"use client";

import type { AgentCreationReceipt, AgentReceiptField } from "../../../../agent/lib/agent-creation-receipt-display";
import { getAgentDetails, getWebhookEndpoint } from "@/lib/console-api";
import { pathForConsoleView } from "@/lib/console-routes";
import { cn } from "@/lib/utils";
import { ArrowRightIcon, ExternalLinkIcon } from "@/components/ui/icons";
import { Fragment, useEffect, useId, useState } from "react";
import { buttonBase, buttonSizes, buttonVariants } from "@/components/ui/action-button";
import { Hint } from "@/components/ui/hint";
import { StatusDot } from "@/components/ui/status-dot";
import { TriggerLinkField } from "./automation-trigger/trigger-link-field";
import { SetupStep } from "./connection-setup-note";
import { ConnectorBrand } from "./connector-brand";
import { AgentRunNow } from "./agent-run-now";
import { AgentBirthMark, useAgentBirth } from "./agent-birth";
import { useKnownAgent } from "./agent-mark";
import { automationAgentAvatarPath } from "../../../../agent/lib/automation-agent-avatar-art";

/** The chat card shape, the same one the connection cards beside it use. */
const receiptCard = "not-prose flex w-full min-w-0 flex-col gap-4 rounded-lg border border-border bg-muted/30 p-4";

/** `live` is true when the card arrives while the chat is open, so the new agent hatches in it. */
export function AgentCreationReceiptCard({ receipt, live = false }: { receipt: AgentCreationReceipt; live?: boolean }) {
  if (receipt.kind === "webhook_setup_required") return <WebhookSetupReceipt receipt={receipt} />;
  return <ActiveAutomationReceipt receipt={receipt} live={live} />;
}

/** The agent as it is now: it may have been switched on or off since the receipt was written. */
function useCurrentAgent(agentId: string): { canRun: boolean; enabled?: boolean; avatarPath?: string; loaded: boolean } {
  const [current, setCurrent] = useState<{ agentId: string; canRun: boolean; enabled?: boolean; avatarPath?: string } | null>(null);
  useEffect(() => {
    let live = true;
    void getAgentDetails(agentId).then(({ agent, canRun: allowed }) => {
      if (!live) return;
      if (agent.agentId !== agentId) setCurrent({ agentId, canRun: false });
      else setCurrent({ agentId, canRun: allowed === true, ...(typeof agent.enabled === "boolean" ? { enabled: agent.enabled } : {}), ...(agent.avatarPath ? { avatarPath: agent.avatarPath } : {}) });
    }).catch(() => { if (live) setCurrent({ agentId, canRun: false }); });
    return () => { live = false; };
  }, [agentId]);
  return current?.agentId === agentId ? { ...current, loaded: true } : { canRun: false, loaded: false };
}

function ReceiptRunNow({ agentId, canRun }: { agentId: string; canRun: boolean }) {
  return canRun ? <AgentRunNow key={agentId} agentId={agentId} /> : null;
}

/**
 * The agent's private link. It is loaded by the signed-in console rather than
 * written into the chat, because whoever has it can start the agent.
 */
function useAgentLink(agentId: string): { link: string | null; failed: boolean } {
  const [link, setLink] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    setLink(null);
    setFailed(false);
    void getWebhookEndpoint(agentId)
      .then(endpoint => {
        if (!live) return;
        if (endpoint === null) setFailed(true);
        else setLink(`${window.location.origin}/eve/v1/automations/webhooks/${endpoint.publicRouteId}`);
      })
      .catch(() => {
        if (live) setFailed(true);
      });
    return () => {
      live = false;
    };
  }, [agentId]);
  return { link, failed };
}

/** "Google Calendar" as the connector key its logo is filed under, "google-calendar". */
function serviceKey(service: string): string {
  return service.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

function WebhookSetupReceipt({ receipt }: { receipt: Extract<AgentCreationReceipt, { kind: "webhook_setup_required" }> }) {
  const titleId = useId();
  const { link, failed } = useAgentLink(receipt.agent.id);
  const current = useCurrentAgent(receipt.agent.id);

  return (
    <section aria-labelledby={titleId} className={receiptCard}>
      <header className="flex items-start gap-3">
        <ConnectorBrand integration={serviceKey(receipt.service)} name={receipt.service} />
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <h3 className="text-item-title text-puffle" id={titleId}>Finish setup in {receipt.service}</h3>
          <p className="text-body text-puffle-muted">{receipt.agent.name} starts working once these steps are done.</p>
        </div>
      </header>

      <ol aria-label="Steps" className="flex flex-col gap-3">
        {receipt.steps.map((step, index) => (
          <SetupStep key={`${index}-${step}`} number={index + 1}>
            <p className="text-body text-puffle">{step}</p>
          </SetupStep>
        ))}
      </ol>

      <div className="flex flex-col gap-1.5">
        <p className="text-action text-puffle">Link to paste in {receipt.service}</p>
        {link === null
          ? <p className={cn("text-body", failed ? "text-destructive" : "text-puffle-muted")} role="status">
              {failed ? "Couldn't load the link. Open the agent and try again." : "Getting your link..."}
            </p>
          : <TriggerLinkField link={link} />}
      </div>

      {receipt.fields.length > 0 && (
        <details className="text-body">
          <summary className="w-fit cursor-pointer select-none text-puffle-muted transition-colors hover:text-puffle">Details</summary>
          <Fields className="mt-2" fields={receipt.fields} />
        </details>
      )}

      <footer className="flex flex-wrap items-center gap-3">
        <ReceiptRunNow key={receipt.agent.id} agentId={receipt.agent.id} canRun={current.canRun} />
        {receipt.configurationUrl !== undefined && (
          <Hint label={receipt.configurationUrl}>
            <a className={cn(buttonBase, buttonVariants.outline, buttonSizes.sm)} href={receipt.configurationUrl} rel="noopener noreferrer" target="_blank">
              Open {receipt.service}
              <ExternalLinkIcon aria-hidden />
            </a>
          </Hint>
        )}
        <AgentLink agent={receipt.agent} />
      </footer>
    </section>
  );
}

/** One fact about the new agent, drawn as a small pill under its name. */
const factPill = "inline-flex max-w-full items-center gap-1.5 break-words rounded-full border border-border px-2.5 py-0.5 text-chip text-puffle";

/**
 * The new agent as the card's subject: its avatar in the middle, where it
 * hatches, then its name, its job and a pill for each setting that matters.
 */
function ActiveAutomationReceipt({ receipt, live }: { receipt: Extract<AgentCreationReceipt, { kind: "active" }>; live: boolean }) {
  const current = useCurrentAgent(receipt.agent.id);
  const avatarPath = useKnownAgent(receipt.agent.id)?.avatarPath
    ?? (receipt.avatarTone === undefined ? undefined : automationAgentAvatarPath(receipt.avatarTone, receipt.avatarShape))
    ?? current.avatarPath;
  const stage = useAgentBirth(receipt.agent.id, live, avatarPath, current.loaded);
  const disabled = (current.enabled ?? receipt.enabled) === false;
  const job = receipt.details?.find(field => field.label === "Job")?.value;
  const facts = receipt.details?.filter(field => field.label !== "Job" && field.label !== "Model" && !(field.label === "Delivers to" && field.value === "Agent run history")) ?? [];
  return (
    <section aria-label="Agent created" className={cn(receiptCard, "agent-birth-card items-center gap-0 px-5 pb-5 pt-6 text-center")} data-birth-stage={stage}>
      <AgentBirthMark avatarPath={avatarPath} className="size-16 text-puffle-muted" stage={stage} />
      <div className="agent-birth-reveal">
        <div className="flex min-w-0 flex-col items-center">
          <h3 className="mt-3 max-w-full break-words text-section-title text-puffle">{receipt.agent.name}</h3>
          {job !== undefined && <p className="mt-1 max-w-full break-words text-body text-puffle-muted">{job}</p>}
          <ul aria-label="Settings" className="mt-3.5 flex max-w-full flex-wrap justify-center gap-1.5">
            <li className={cn(factPill, disabled && "text-puffle-muted")}>
              <StatusDot tone={disabled ? "muted" : "success"} />
              {disabled ? "Disabled" : "Active"}
            </li>
            {facts.map((field, index) => (
              <li className={factPill} key={`${index}-${field.label}`}>
                <span className="sr-only">{field.label}: </span>
                <span className="min-w-0 [overflow-wrap:anywhere]">{field.value}</span>
              </li>
            ))}
          </ul>
          <footer className="mt-4 flex flex-wrap items-center justify-center gap-3">
            <ReceiptRunNow key={receipt.agent.id} agentId={receipt.agent.id} canRun={current.canRun} />
            <AgentLink agent={receipt.agent} />
          </footer>
        </div>
      </div>
    </section>
  );
}

function Fields({ fields, className }: { fields: AgentReceiptField[]; className?: string }) {
  return (
    <dl className={cn("grid gap-x-4 gap-y-1.5 text-body sm:grid-cols-[auto_minmax(0,1fr)]", className)}>
      {fields.map((field, index) => (
        <Fragment key={`${index}-${field.label}`}>
          <dt className="text-puffle-muted">{field.label}</dt>
          <dd className="min-w-0 break-words text-puffle">{field.value}</dd>
        </Fragment>
      ))}
    </dl>
  );
}

/**
 * Opens the agent in this tab, without reloading the console: the address
 * moves to the agent's page and the console's own history listener shows it.
 * It stays a real link, so a modified or middle click still opens a new tab.
 */
function AgentLink({ agent }: { agent: AgentCreationReceipt["agent"] }) {
  const href = `${pathForConsoleView("automations")}/id:${agent.id}`;
  return (
    <Hint label={agent.name}>
      <a
        aria-label="View agent"
        className="inline-flex items-center gap-1 text-action text-puffle underline-offset-4 hover:underline [&_svg]:size-3.5"
        href={href}
        onClick={(event) => {
          if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
          event.preventDefault();
          window.history.pushState(null, "", href);
          window.dispatchEvent(new PopStateEvent("popstate"));
        }}
      >
        View agent
        <ArrowRightIcon aria-hidden />
      </a>
    </Hint>
  );
}
