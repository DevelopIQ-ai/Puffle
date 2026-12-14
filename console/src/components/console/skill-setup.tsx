"use client";

import { lazy, Suspense, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { clearSkillCredential, decideSkillProposal, getSkillSetup, listConnections, prepareSkillProviders, saveSkillCredential, type ExternalInventory, type GitHubConnectionSummary, type SkillSetupView } from "@/lib/console-api";
import { ActionButton } from "@/components/ui/action-button";
import { Input } from "@/components/ui/input";
import { Notice } from "@/components/ui/notice";
import { PillLabel } from "@/components/ui/pill-label";
import { SidePanelBody, SidePanelFooter, SidePanelHeader, SidePanelSection } from "@/components/ui/side-panel";
const PluginPanel = lazy(() => import("./connection-management").then(module => ({ default: module.PluginPanel })));
import { ConnectorTile } from "./connector-brand";

const STATUS: Record<SkillSetupView["status"], string> = {
  unchecked: "Awaiting proposal", needs_setup: "Needs setup", needs_review: "Setup needs review", connections_ready: "Not yet run",
  ready: "Ready", ready_limited: "Ready with optional providers missing", unsupported: "Unsupported runtime", stale: "Setup needs review"
};

type Requirement = SkillSetupView["requirements"][number];

/** The provider action Skills offers: connect when the verified form exists,
 * prepare or retry through the durable job, or the recorded explanation.
 * `label` names the provider for assistive tech; `short` is the button text,
 * because the row already shows the provider's name. */
function providerAction(item: Requirement, integrations: readonly { slug: string }[]): {
  kind: "connect" | "preparing" | "retry" | "unprepared" | "unsupported" | "failed";
  label: string; short: string; detail?: string;
} {
  const listed = integrations.some(provider => provider.slug === item.integration);
  const form = item.form;
  const connect = { label: `Connect ${item.label}`, short: "Connect" };
  // A documented API-key provider takes its key directly: the skill-scoped key
  // is the credential for this skill even when a plugin account also exists.
  if (form?.kind === "key" && form.status === "ready") {
    return form.credential ? { kind: "connect", label: `Update ${item.label} key`, short: "Update key" } : { kind: "connect", ...connect };
  }
  // A listed connector already has its verified form: any state can connect or manage.
  if (listed) return item.state === "connected" ? { kind: "connect", label: `Manage ${item.label} connection`, short: "Manage" } : { kind: "connect", ...connect };
  switch (form?.status) {
    case "ready": return { kind: "preparing", label: `${item.label} form ready`, short: "Waiting",
      detail: "Form verified. Check setup to refresh the provider list." };
    case "preparing": return { kind: "preparing", label: `Preparing ${item.label}`, short: "Preparing..." };
    case "failed": return form.retryable
      ? { kind: "retry", label: `Retry ${item.label} setup`, short: "Retry", detail: form.message }
      : { kind: "failed", ...connect, detail: form.message ?? "Preparation failed and its retries are used up." };
    case "unsupported": return { kind: "unsupported", ...connect, detail: form.message ?? "This provider can't be connected directly." };
    default: return { kind: "unprepared", ...connect, detail: "Not prepared during skill installation. Continue setup to classify it." };
  }
}

/** What the setup still needs from the person, in one line, or nothing when the status says it all. */
function statusHint(setup: SkillSetupView): string | null {
  if (setup.proposal) return null;
  if (setup.requirements.length === 0) return setup.configuration
    ? "Continue setup to review the skill's requirements."
    : "Continue setup so Puffle can find this skill's providers.";
  switch (setup.status) {
    case "unchecked": return "Continue setup to inspect this skill's requirements.";
    case "needs_review": return "The provider list needs review before setup can be confirmed.";
    case "connections_ready": return setup.requirements.some(item => item.state === "needs_connector")
      ? "Optional providers don't block running the skill."
      : "The runtime is verified on the first successful run.";
    case "ready_limited": return "Features that need the missing optional providers stay off.";
    default: return null;
  }
}

/** Short facts about the saved setup: runtime, workflow size, last check. */
function setupFacts(setup: SkillSetupView): string[] {
  const facts: string[] = [];
  const runtime = setup.configuration?.runtime;
  if (runtime) facts.push(runtime === "instructions" ? "Instructions only" : `${runtime.charAt(0).toUpperCase()}${runtime.slice(1)} runtime`);
  const steps = setup.configuration?.workflow?.length ?? 0;
  if (steps) facts.push(`${steps} workflow ${steps === 1 ? "step" : "steps"}`);
  if (setup.verifiedAt) facts.push(`Verified ${new Date(setup.verifiedAt).toLocaleString()}`);
  return facts;
}

/** The headline status of a skill's setup, worded for a person. */
function statusLabelOf(setup: SkillSetupView | null): string {
  return setup?.proposal ? "Approval needed" : setup?.requirements.some(item => item.state === "needs_connector"
      && (item.required || item.form === undefined || item.form.status === "unprepared"))
    ? "Provider forms need setup"
    : setup ? STATUS[setup.status] : "Checking setup...";
}

export interface SkillSetupState {
  setup: SkillSetupView | null;
  external: ExternalInventory;
  github: GitHubConnectionSummary | null;
  error: string | null;
  loading: boolean;
  preparing: string | null;
  /** The headline status, such as "Ready" or "Provider forms need setup". */
  statusLabel: string;
  /** Setup is checked and the skill can run. */
  ready: boolean;
  refresh: () => Promise<void>;
  prepare: (integration?: string) => Promise<void>;
  setExternal: (value: ExternalInventory) => void;
  setGithub: (value: GitHubConnectionSummary | null) => void;
  setError: (message: string | null) => void;
}

/**
 * A skill's setup and the workspace's connections, loaded together and kept
 * fresh. While `active`, provider forms that are still being prepared keep
 * the resumable job moving and are polled until they settle. Nothing is
 * loaded while `enabled` is false, for a skill that has no setup.
 */
export function useSkillSetup(name: string, canManage: boolean, { enabled = true, active = false }: { enabled?: boolean; active?: boolean } = {}): SkillSetupState {
  const [setup, setSetup] = useState<SkillSetupView | null>(null);
  const [external, setExternal] = useState<ExternalInventory>({ status: "not_configured" });
  const [github, setGithub] = useState<GitHubConnectionSummary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [preparing, setPreparing] = useState<string | null>(null);
  const sequence = useRef(0);
  const refresh = useCallback(async () => {
    const ticket = ++sequence.current;
    setLoading(true);
    try {
      const [status, connections] = await Promise.all([getSkillSetup(name), listConnections({ fresh: true })]);
      if (ticket !== sequence.current) return;
      setSetup(status); setExternal(connections.external); setGithub(connections.github); setError(null);
    } catch {
      if (ticket === sequence.current) setError("Could not check setup. Try again.");
    } finally { if (ticket === sequence.current) setLoading(false); }
  }, [name]);
  useEffect(() => {
    if (!enabled) return;
    void refresh();
    return () => { sequence.current += 1; };
  }, [enabled, refresh]);
  const prepare = useCallback(async (integration?: string) => {
    if (!canManage) return;
    setPreparing(integration ?? "*");
    try {
      await prepareSkillProviders(name, integration);
    } catch {
      setError("Provider preparation could not run. Check setup or continue with Puffle.");
    } finally {
      setPreparing(null);
      void refresh();
    }
  }, [name, canManage, refresh]);
  // While any form is still being prepared or queued with a saved definition,
  // keep advancing and polling the resumable job. An unclassified provider
  // (no definition) waits on setup, so polling stops on its own.
  const pendingForms = setup?.requirements.filter(item =>
    item.form?.status === "preparing" || (item.form?.status === "unprepared" && item.form.definition === true)) ?? [];
  useEffect(() => {
    if (!enabled || !active || !canManage || !pendingForms.length) return;
    const timer = setTimeout(() => { void prepare(); }, 4000);
    return () => clearTimeout(timer);
  }, [enabled, active, canManage, pendingForms.length, prepare]);
  const statusLabel = error && !setup ? "Setup status unavailable" : statusLabelOf(setup);
  const ready = statusLabel !== "Provider forms need setup"
    && (setup?.status === "ready" || setup?.status === "connections_ready" || setup?.status === "ready_limited");
  return { setup, external, github, error, loading, preparing, statusLabel, ready, refresh, prepare, setExternal, setGithub, setError };
}

/** The setup status as a pill: green once the skill can run. */
export function SkillSetupStatus({ state }: { state: SkillSetupState }) {
  return <PillLabel role="status" variant={state.ready ? "success" : "neutral"}>{state.statusLabel}</PillLabel>;
}

/**
 * Setup as a side panel view: where it stands and one row per provider, or
 * the account panel or key form for the provider picked. Back returns from a
 * provider to the list, and from the list to the view that opened setup.
 */
export function SkillSetupPanel({ name, canManage, onStartChat, state, onBack }: {
  name: string; canManage: boolean; onStartChat?: (prompt: string) => void; state: SkillSetupState; onBack: () => void;
}) {
  const { setup, external, github, loading, refresh, prepare, setExternal, setGithub, setError } = state;
  const [provider, setProvider] = useState<string | null>(null);
  const ask = () => onStartChat?.(`Finish setting up the installed skill ${JSON.stringify(name)}. Check its setup requirements and help me connect any required providers securely.`);
  // The skill-scoped key form wins over a listed plugin account: the key a
  // manager stored for this skill is the credential the skill's calls use.
  const requirement = provider ? setup?.requirements.find(item => item.integration === provider) : undefined;
  const keyed = requirement?.form?.kind === "key" ? requirement : undefined;
  const integration = provider && !keyed && external.status === "ready" ? external.integrations.find(item => item.slug === provider) : undefined;
  const listing = !integration && !keyed;
  const canContinue = !!onStartChat && !setup?.proposal && (!setup?.configuration || setup.status === "needs_review" || setup.status === "stale"
    || setup.requirements.some(item => (item.required && ["needs_connector", "needs_operation", "unknown"].includes(item.state))
      || item.form === undefined || item.form.status === "unprepared" || (item.form.status === "failed" && !item.form.retryable)));

  return <>
    <SidePanelHeader onBack={listing ? onBack : () => setProvider(null)} backLabel={listing ? "Details" : "Providers"}
      title={keyed ? `${keyed.label} API key` : integration ? integration.label : `Set up ${name}`}
      description={listing ? undefined : requirement?.reason} />
    <SidePanelBody>
      {integration ? <Suspense fallback={<span className="text-body text-puffle-muted">Loading connection setup...</span>}>
        <PluginPanel integration={integration} external={external} github={github} canManage={canManage}
          initialView="accounts" defaultScope="personal" autoStart={integration.connections.length === 0} onClose={() => { setProvider(null); void refresh(); }}
          onExternalChanged={value => { setExternal(value); void refresh(); }} onGitHubChanged={setGithub} onError={setError} /></Suspense>
        : keyed ? <KeyEntryForm name={name} item={keyed} canManage={canManage} onError={setError} onSaved={() => { setProvider(null); void refresh(); }} />
        : <SetupOverview name={name} state={state} canManage={canManage} onConnect={setProvider} onRetry={integration => void prepare(integration)} />}
    </SidePanelBody>
    {listing && <SidePanelFooter>
      <ActionButton size="sm" disabled={loading} onClick={() => void refresh()}>{loading ? "Checking..." : "Check setup"}</ActionButton>
      {canContinue && <ActionButton size="sm" variant="primary" onClick={ask}>Continue setup with Puffle</ActionButton>}
    </SidePanelFooter>}
  </>;
}

/** Setup's main view: where it stands, the skill's own notes, and one row per provider. */
function SetupOverview({ name, state, canManage, onConnect, onRetry }: {
  name: string; state: SkillSetupState; canManage: boolean; onConnect: (integration: string) => void; onRetry: (integration: string) => void;
}) {
  const { setup, external, preparing, error, setError } = state;
  const hint = setup ? statusHint(setup) : null;
  const facts = setup ? setupFacts(setup) : [];
  const requirements = setup?.requirements ?? [];
  const required = requirements.filter(item => item.required).length;
  const counts = [required && `${required} required`, requirements.length - required && `${requirements.length - required} optional`].filter(Boolean).join(" · ");
  return <>
    {error && <Notice onDismiss={() => setError(null)}>{error}</Notice>}
    {setup?.proposal && <ProposalCard key={setup.proposal.id} name={name} proposal={setup.proposal} canManage={canManage} onChanged={state.refresh} onError={setError} />}
    <section className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5">
        <SkillSetupStatus state={state} />
        {facts.map(fact => <span className="text-caption text-puffle-muted" key={fact}>{fact}</span>)}
      </div>
      {hint && <span className="text-body text-puffle-muted">{hint}</span>}
    </section>
    {setup?.missingCredentials?.length ? <Notice tone="warning">Provider fields aren't prepared for {setup.missingCredentials.join(", ")}.</Notice> : null}
    {setup?.configuration?.notes && <SidePanelSection title="About this skill">
      <span className="whitespace-pre-line text-body text-puffle-muted">{setup.configuration.notes}</span>
    </SidePanelSection>}
    {requirements.length > 0 && <SidePanelSection title="Providers" meta={counts}>
      <span className="-mt-2 text-body text-puffle-muted">Keys stay out of chat and skill files. Personal accounts are only available to you.</span>
      <ul className="flex flex-col gap-2">
        {requirements.map(item => <ProviderRow key={item.integration} item={item} preparing={preparing} canManage={canManage}
          action={providerAction(item, external.status === "ready" ? external.integrations : [])} onConnect={onConnect} onRetry={onRetry} />)}
      </ul>
    </SidePanelSection>}
  </>;
}

/** One provider: its mark, name and why the skill uses it, with the one action it offers. */
function ProviderRow({ item, action, preparing, canManage, onConnect, onRetry }: {
  item: Requirement; action: ReturnType<typeof providerAction>; preparing: string | null; canManage: boolean;
  onConnect: (integration: string) => void; onRetry: (integration: string) => void;
}) {
  const keySaved = item.form?.kind === "key" && item.form.credential;
  const done = item.state === "connected" || (keySaved && item.state !== "needs_operation");
  const note = item.state === "needs_operation" ? "Read operations need verification before this provider can be used." : action.detail;
  let button: ReactNode;
  switch (action.kind) {
    case "connect":
      button = <ActionButton aria-label={action.label} size="sm" variant={done ? "text" : "outline"} onClick={() => onConnect(item.integration)}>{action.short}</ActionButton>;
      break;
    case "retry":
      button = <ActionButton aria-label={action.label} size="sm" disabled={!canManage || preparing !== null} onClick={() => onRetry(item.integration)}>
        {preparing === item.integration ? "Preparing..." : action.short}</ActionButton>;
      break;
    default:
      button = <ActionButton aria-label={action.label} size="sm" disabled>{action.kind === "preparing" && preparing ? "Preparing..." : action.short}</ActionButton>;
  }
  return <li className="flex items-start gap-3 rounded-[10px] border border-[#E9E9E9] px-3.5 py-3 dark:border-border">
    <ConnectorTile integration={item.integration} name={item.label} />
    <div className="flex min-w-0 flex-1 flex-col gap-0.5">
      <div className="flex min-h-5 flex-wrap items-center gap-2">
        <h4 className="truncate text-item-title text-puffle">{item.label}</h4>
        <PillLabel variant={item.required ? "outline" : "neutral"}>{item.required ? "Required" : "Optional"}</PillLabel>
      </div>
      <span className="text-body text-puffle-muted">{item.reason}</span>
      {note && <span className="mt-1 text-caption text-puffle-muted">{note}</span>}
    </div>
    <div className="flex shrink-0 items-center gap-2 self-center">
      {done && <PillLabel role="status" variant="success">{keySaved ? "Key saved" : "Connected"}</PillLabel>}
      {button}
    </div>
  </li>;
}

/** One drafted setup awaiting a manager's decision: the complete contract
 * from the model's propose call, published atomically on approve. */
function ProposalCard({ name, proposal, canManage, onChanged, onError }: {
  name: string; proposal: NonNullable<SkillSetupView["proposal"]>; canManage: boolean;
  onChanged: () => Promise<void>; onError: (message: string | null) => void;
}) {
  const [saving, setSaving] = useState(false);
  const decide = async (decision: "approve" | "reject") => {
    if (saving || !canManage) return;
    setSaving(true);
    try {
      await decideSkillProposal(name, proposal.id, decision);
      await onChanged();
    } catch {
      onError("This proposal could not be saved. Refresh to review its current version.");
    } finally { setSaving(false); }
  };
  const execution = proposal.configuration.execution;
  return <SidePanelSection title="Approve skill setup">
    <dl className="flex flex-col gap-4 text-body text-puffle">
      <div><dt className="text-item-title">Source</dt><dd className="break-all">
        <a href={proposal.source.url} target="_blank" rel="noreferrer" className="underline">{proposal.source.repository ?? proposal.source.url}</a>
        {proposal.source.commit && <p className="font-mono text-caption">Commit: {proposal.source.commit}</p>}
        <p className="font-mono text-caption">SHA-256: {proposal.source.sha256}</p>
      </dd></div>
      <div><dt className="text-item-title">Runs</dt><dd>
        {execution?.commands.length ? execution.commands.map(command => <p key={command.id} className="break-all font-mono">{command.argv.join(" ")}</p>) : "Instructions only"}
        {execution?.setup.length ? <details className="mt-2"><summary>Dependency setup</summary>
          {execution.setup.map((argv, index) => <p key={index} className="break-all font-mono">{argv.join(" ")}</p>)}</details> : null}
      </dd></div>
      <div><dt className="text-item-title">Reaches</dt><dd>{execution?.hosts.length ? execution.hosts.join(", ") : "No public runtime hosts"}</dd>
        {execution?.hostCapabilities.length ? <dd>Host capabilities: {execution.hostCapabilities.join(", ")}</dd> : null}
      </div>
      <div><dt className="text-item-title">Accounts</dt><dd>
        {proposal.configuration.requirements.length ? <ul>{proposal.configuration.requirements.map(item => <li key={item.integration}>
          {item.label} ({item.required ? "required" : "optional"}): {item.reason}
        </li>)}</ul> : "No accounts required"}
        {proposal.configuration.requirements.length > 0 && <p className="mt-1 text-caption text-puffle-muted">Secure key and sign-in forms appear after approval. Keys stay out of chat and the computer.</p>}
      </dd></div>
      <div><dt className="text-item-title">Files</dt><dd>{execution?.files.length ? execution.files.join(", ") : "No additional input files"}</dd></div>
    </dl>
    <details><summary className="cursor-pointer text-action">Details</summary>
      <pre className="mt-2 max-h-72 overflow-auto whitespace-pre-wrap break-all text-caption">{JSON.stringify({
        configuration: proposal.configuration, providerDefinitions: proposal.providerDefinitions
      }, null, 2)}</pre>
    </details>
    <div className="flex justify-end gap-2">
      {!canManage && <span className="text-caption text-puffle-muted">A workspace manager approves this proposal.</span>}
      <ActionButton size="sm" disabled={!canManage || saving} onClick={() => void decide("reject")}>Reject</ActionButton>
      <ActionButton size="sm" variant="primary" disabled={!canManage || saving} onClick={() => void decide("approve")}>{saving ? "Saving..." : "Approve"}</ActionButton>
    </div>
  </SidePanelSection>;
}

/** The direct key form for a verified apiKey provider: one secure field per
 * documented credential variable. The value posts to the tenant's sealed
 * credential store and is never read back to the browser. */
function KeyEntryForm({ name, item, canManage, onError, onSaved }: {
  name: string; item: Requirement; canManage: boolean;
  onError: (message: string | null) => void; onSaved: () => void;
}) {
  const fields = item.form?.fields?.length ? item.form.fields : ["token"];
  const [values, setValues] = useState<Record<string, string>>({});
  const [grants, setGrants] = useState<string[]>(() => item.form?.operations?.filter(op => op.allowed).map(op => op.name) ?? []);
  const [saving, setSaving] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const permissionsOnly = !!item.form?.credential && !!item.form?.formId && fields.every(field => !(values[field] ?? "").trim());
  const filled = permissionsOnly || fields.every(field => (values[field] ?? "").trim().length > 0);
  const save = async () => {
    if (!filled || saving) return;
    setFormError(null);
    setSaving(true);
    try {
      await saveSkillCredential(name, item.integration, permissionsOnly ? {} : Object.fromEntries(fields.map(field => [field, values[field]!.trim()])),
        item.form?.formId ? { formId: item.form.formId, operations: grants } : undefined);
      onSaved();
    } catch (cause) {
      const message = cause instanceof Error && cause.message === "key_form_unavailable"
        ? "This form changed. Go back and reopen setup before saving."
        : "The key or permissions could not be saved. Try again.";
      setFormError(message); onError(message);
    } finally { setSaving(false); }
  };
  const remove = async () => {
    if (removing) return;
    setFormError(null);
    setRemoving(true);
    try {
      await clearSkillCredential(name, item.integration);
      onSaved();
    } catch {
      const message = "The saved key could not be removed. Try again.";
      setFormError(message); onError(message);
    } finally { setRemoving(false); }
  };
  return <form onSubmit={event => { event.preventDefault(); void save(); }} className="flex flex-col gap-7">
    {formError && <Notice>{formError}</Notice>}
    <div className="flex flex-col gap-3">
      {fields.map(field => <label key={field} className="flex flex-col gap-1.5">
        <span className="text-action text-puffle">{fields.length > 1 ? field : "API key"}</span>
        <Input className="h-9" type="password" autoComplete="off" disabled={!canManage || saving}
          value={values[field] ?? ""} onChange={event => setValues(current => ({ ...current, [field]: event.target.value }))}
          placeholder={item.form?.credential ? "A key is saved. Enter a new one to replace it" : "Paste the key here"} />
      </label>)}
      <span className="text-caption text-puffle-muted">
        Stored sealed in your workspace and sent only to this provider's verified endpoint.
        {item.environment.length > 0 && <> Documented as <code className="font-mono">{item.environment.join(", ")}</code>.</>}
      </span>
    </div>
    {/* A floated legend is laid out as an ordinary flex item instead of in the fieldset's border. */}
    <fieldset className="flex min-w-0 flex-col" disabled={!canManage || saving}>
      <legend className="float-left w-full text-item-title text-puffle">Allowed read operations</legend>
      <span className="mt-0.5 mb-3 text-body text-puffle-muted">Only selected requests can use this key. Pick ones that only read data.</span>
      {item.form?.operations?.length ? <ul className="flex flex-col divide-y divide-[#E9E9E9] rounded-[10px] border border-[#E9E9E9] dark:divide-border dark:border-border">
        {item.form.operations.map(op => <li key={op.name}>
          <label className="flex cursor-pointer items-start gap-3 px-3.5 py-2.5">
            <input className="mt-0.5 size-3.5 shrink-0 accent-[var(--puffle-fill)]" type="checkbox" checked={grants.includes(op.name)}
              onChange={event => setGrants(current => event.target.checked ? [...current, op.name] : current.filter(name => name !== op.name))} />
            <span className="flex min-w-0 flex-col gap-0.5">
              {/* The full path stays readable: two requests can share a long prefix. */}
              <span className="flex min-w-0 items-baseline gap-2">
                <span className="shrink-0 text-chip text-puffle-muted">{op.method}</span>{" "}
                <code className="min-w-0 break-all font-mono text-body text-puffle">{op.path}</code>
              </span>
              {op.description && <span className="text-caption text-puffle-muted">{op.description}</span>}
            </span>
          </label>
        </li>)}
      </ul> : <span className="text-body text-puffle-muted">No read operations are documented yet. Continue skill setup to add them before using this key.</span>}
    </fieldset>
    <div className="flex flex-wrap items-center justify-end gap-2">
      {!canManage && <span className="mr-auto text-caption text-puffle-muted">A workspace manager saves credentials.</span>}
      {item.form?.credential && <ActionButton size="sm" disabled={!canManage || removing} onClick={() => void remove()}>{removing ? "Removing..." : "Remove key"}</ActionButton>}
      <ActionButton size="sm" variant="primary" type="submit" disabled={!canManage || !filled || saving}>
        {saving ? "Saving..." : permissionsOnly ? "Save permissions" : item.form?.credential ? "Replace key" : "Save key"}</ActionButton>
    </div>
  </form>;
}
