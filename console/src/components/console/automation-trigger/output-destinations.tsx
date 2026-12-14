import { useEffect, useState, type ReactNode } from "react";
import { CornerDownRightIcon, HashIcon, PlusIcon, WebhookIcon, XIcon } from "@/components/ui/icons";
import { EmailMark, SlackMark } from "../brand-icons";
import { ActionButton } from "@/components/ui/action-button";
import { PillButton, PillInput, PillSelect, PillText, type PillOption } from "@/components/ui/pill-controls";
import { configText } from "@/lib/automation-editor";
import type { DirectAgentDestination } from "@/lib/console-api";
import { IconButton } from "@/components/ui/icon-button";
import { ConnectServiceDialog, type ConnectableService } from "./connect-service-dialog";
import {
  useSlackChannels,
  type DestinationAccount,
  type DestinationInventory,
  type SlackChannelState,
} from "./use-destination-inventory";

const DESTINATION_TYPES: PillOption[] = [
  { value: "slack", label: "Slack", icon: <SlackMark /> },
  { value: "email", label: "Email", icon: <EmailMark /> },
  { value: "webhook", label: "Webhook", icon: <WebhookIcon /> },
];

const WEBHOOK_FORMATS: PillOption[] = [
  { value: "auto", label: "Format: automatic" },
  { value: "json", label: "JSON" },
  { value: "slack", label: "Slack" },
  { value: "discord", label: "Discord" },
  { value: "teams", label: "Microsoft Teams" },
];

/** The mark shown beside a destination's workspaces. */
const SERVICE_ICONS: Record<string, ReactNode> = { slack: <SlackMark />, email: <EmailMark /> };

// eslint-disable-next-line @next/next/no-img-element

function slackChannelPlaceholder(state?: SlackChannelState): string {
  if (state === undefined || state.status === "loading") return "Loading Slack channels...";
  if (state.status === "error") return "Could not load Slack channels";
  if (state.channels.length === 0) return "No joined Slack channels";
  return "Select Slack channel";
}

function accountConfig(account: DestinationAccount | undefined): Record<string, string> {
  if (!account) return {};
  if (account.type === "email") return { connection: account.routingId };
  return account.kind === "workspace"
    ? { workspace: account.routingId, workspaceName: account.label }
    : { connection: account.routingId, workspaceName: account.label };
}

/** A new destination, preselecting the account when exactly one can take it. */
function newDestination(type: string, accounts: DestinationAccount[]): DirectAgentDestination {
  if (type === "webhook") return { destinationId: crypto.randomUUID(), type, version: 1, config: { url: "" } };
  const candidates = accounts.filter((account) => account.type === type);
  return {
    destinationId: crypto.randomUUID(),
    type,
    version: 1,
    config: { target: "", ...(candidates.length === 1 ? accountConfig(candidates[0]) : {}) },
  };
}

/**
 * Where each run's result goes. Puffle always keeps it; each added row sends
 * it somewhere else too, and is fixed to the service it was added for.
 */
export function OutputDestinations({
  destinations,
  onChange,
  inventory,
  onConnect,
  onEmailAccountRequiredChange,
}: {
  destinations: DirectAgentDestination[];
  onChange: (destinations: DirectAgentDestination[]) => void;
  /** Loaded by the caller so the accounts are ready before this section is shown. */
  inventory: DestinationInventory;
  /** Opens a service's connection in Plugins, offered when it is not connected yet. */
  onConnect?: (service: ConnectableService) => void;
  onEmailAccountRequiredChange?: (required: boolean) => void;
}) {
  // An unset email sender is usable only when one shared account can be chosen.
  // A failed inventory read does not prove that an existing sender is missing.
  const allowAutomaticEmail = inventory.status !== "ready"
    || inventory.accounts.filter((account) => account.type === "email" && !account.personal).length === 1;
  useEffect(() => {
    onEmailAccountRequiredChange?.(!allowAutomaticEmail);
  }, [allowAutomaticEmail, onEmailAccountRequiredChange]);
  const workspaceIds = destinations.flatMap((destination) => {
    const workspace = configText(destination.config, "workspace");
    return workspace ? [workspace] : [];
  });
  const slack = useSlackChannels(workspaceIds);
  const add = (type: string) => onChange([...destinations, newDestination(type, inventory.accounts)]);
  // Wait for the accounts before choosing the default destination service.
  const [waitingForAccounts, setWaitingForAccounts] = useState(false);
  const [connectPrompt, setConnectPrompt] = useState<ConnectableService | null>(null);
  const firstLoad = inventory.status === "loading" && inventory.accounts.length === 0;
  // A service with no connected account cannot deliver, so picking it asks the
  // person to connect it instead of adding a row that could never be saved
  // usefully. If the list failed to load we cannot tell, so the row is added.
  const needsConnection = (type: string): ConnectableService | null => {
    if (inventory.status !== "ready") return null;
    if (type === "slack" && !inventory.accounts.some((account) => account.type === type)) return type;
    if (type === "email" && !inventory.emailReady) return "email";
    return null;
  };
  const request = (type: string) => {
    const missing = needsConnection(type);
    if (missing) setConnectPrompt(missing);
    else add(type);
  };
  /**
   * What a new destination starts as. Slack unless this workspace cannot reach
   * Slack, in which case the first service it can reach, so pressing the button
   * adds something usable rather than asking to connect the same service again.
   */
  const defaultType = () =>
    DESTINATION_TYPES.map((option) => String(option.value)).find((type) => !needsConnection(type)) ?? "slack";
  useEffect(() => {
    if (!waitingForAccounts || firstLoad) return;
    request(defaultType());
    setWaitingForAccounts(false);
    // `request` reads the latest destinations and accounts on this render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [waitingForAccounts, firstLoad]);
  const update = (index: number, next: DirectAgentDestination) =>
    onChange(destinations.map((item, i) => (i === index ? next : item)));

  return (
    <div className="flex flex-col gap-2 px-3 py-2.5 sm:flex-row sm:items-start">
      <span className="flex h-7 shrink-0 items-center gap-2">
        <CornerDownRightIcon aria-hidden="true" className="size-3.5 text-[#9A9A9A] dark:text-muted-foreground" />
        <PillText>Output to</PillText>
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-2">
        <PillText>Agent history in Puffle</PillText>
        {destinations.map((destination, index) => (
          <DestinationRow
            accounts={inventory.accounts}
            allowAutomaticEmail={allowAutomaticEmail}
            destination={destination}
            index={index}
            key={destination.destinationId}
            onChange={(next) => update(index, next)}
            onRequestType={(type) => {
              const missing = needsConnection(type);
              if (missing) setConnectPrompt(missing);
              else update(index, { ...newDestination(type, inventory.accounts), destinationId: destination.destinationId });
            }}
            onRemove={() => onChange(destinations.filter((_, i) => i !== index))}
            onRetryChannels={(workspaceId) => void slack.load(workspaceId)}
            slackChannels={slack.channels}
          />
        ))}
        {inventory.status === "error" && (
          <div className="flex flex-wrap items-center gap-2 text-body text-destructive" role="alert">
            <span>Could not load all destination workspaces.</span>
            <PillButton onClick={() => void inventory.reload()}>Retry</PillButton>
          </div>
        )}
      </div>
      {/* One press adds a destination rather than asking which kind first: it
          arrives set to Slack, and the row says so in a menu that can be
          changed to Email. */}
      <ActionButton
        aria-busy={waitingForAccounts || undefined}
        className="shrink-0 self-start"
        disabled={waitingForAccounts}
        onClick={() => (firstLoad ? setWaitingForAccounts(true) : request(defaultType()))}
        size="sm"
        variant="dashed"
      >
        <PlusIcon /> Add destination
      </ActionButton>
      <ConnectServiceDialog onClose={() => setConnectPrompt(null)} onConnect={onConnect} service={connectPrompt} />
    </div>
  );
}

function DestinationRow({
  destination,
  index,
  accounts,
  allowAutomaticEmail,
  slackChannels,
  onChange,
  onRemove,
  onRequestType,
  onRetryChannels,
}: {
  destination: DirectAgentDestination;
  index: number;
  accounts: DestinationAccount[];
  allowAutomaticEmail: boolean;
  slackChannels: Record<string, SlackChannelState>;
  onChange: (next: DirectAgentDestination) => void;
  onRemove: () => void;
  /** Asks for another service, which may need connecting before it can be set. */
  onRequestType: (type: string) => void;
  onRetryChannels: (workspaceId: string) => void;
}) {
  const position = index + 1;
  const config = (destination.config ?? {}) as Record<string, unknown>;
  const workspaceId = configText(config, "workspace");
  const connectionId = configText(config, "connection");
  const selectedAccountId = workspaceId ? `workspace:${workspaceId}` : connectionId ? `connection:${connectionId}` : "";
  const target = configText(config, "target");
  const usesAccount = destination.type === "slack" || destination.type === "email";
  const email = destination.type === "email";
  const channelState = workspaceId ? slackChannels[workspaceId] : undefined;
  const setConfig = (next: Record<string, unknown>) => onChange({ ...destination, config: next });

  const accountOptions = [false, true].map((personal) => ({
    label: personal ? "Personal" : "Organization",
    options: accounts
      .filter((account) => account.type === destination.type && account.personal === personal)
      .map((account) => ({
        value: account.id,
        label: account.id === selectedAccountId ? configText(config, "workspaceName", account.label) : account.label,
        icon: SERVICE_ICONS[destination.type],
      })),
  }));
  if (selectedAccountId && !accounts.some((account) => account.id === selectedAccountId)) {
    accountOptions.unshift({
      label: "Saved",
      options: [{
        value: selectedAccountId,
        label: configText(config, "workspaceName", email ? "Saved email account" : "Saved workspace"),
        icon: SERVICE_ICONS[destination.type],
      }],
    });
  }
  if (email && allowAutomaticEmail) accountOptions.push({
    label: "Automatic",
    options: [{ value: "automatic", label: "Shared email account (automatic)", icon: <EmailMark /> }],
  });

  const channelOptions: PillOption[] = [
    ...(target && !channelState?.channels.some((channel) => channel.id === target)
      ? [{ value: target, label: configText(config, "channelName", target), icon: <HashIcon /> }]
      : []),
    ...(channelState?.channels ?? []).map((channel) => ({
      value: channel.id,
      label: `${channel.name}${channel.private ? " (private)" : ""}`,
      icon: <HashIcon />,
    })),
  ];

  if (destination.type === "webhook") {
    return <WebhookDestinationRow config={config} onChange={setConfig} onRemove={onRemove} onRequestType={onRequestType} position={position} />;
  }

  return (
    <div className="flex flex-wrap items-center gap-2">
      <PillSelect
        aria-label={`Destination ${position} service`}
        onValueChange={onRequestType}
        options={DESTINATION_TYPES}
        value={destination.type}
      />
      {usesAccount && (
        <PillSelect
          aria-label={`Destination ${position} ${email ? "email account" : "Slack workspace"}`}
          className="max-w-56"
          onValueChange={(id) => {
            const account = accounts.find((candidate) => candidate.id === id);
            setConfig({ target: email ? target : "", ...accountConfig(account) });
          }}
          options={accountOptions.filter((group) => group.options.length > 0)}
          placeholder={email ? "Select email account" : "Select Slack workspace"}
          required={!email || !allowAutomaticEmail}
          value={selectedAccountId || (email && allowAutomaticEmail ? "automatic" : "")}
        />
      )}
      {destination.type === "slack" && workspaceId ? (
        <>
          <PillSelect
            aria-label={`Destination ${position} target`}
            className="min-w-40 flex-1"
            onValueChange={(id) => {
              const channel = channelState?.channels.find((candidate) => candidate.id === id);
              setConfig({ ...config, target: id, channelName: channel?.name ?? "" });
            }}
            options={channelOptions}
            placeholder={slackChannelPlaceholder(channelState)}
            required
            value={target}
          />
          {channelState?.status === "error" && (
            <PillButton onClick={() => onRetryChannels(workspaceId)}>Retry channels</PillButton>
          )}
        </>
      ) : (
        <PillInput
          aria-label={`Destination ${position} target`}
          className="min-w-40 flex-1"
          onChange={(event) =>
            setConfig({
              ...config,
              target: event.target.value,
              ...(destination.type === "slack" ? { channelName: event.target.value.replace(/^#/u, "") } : {}),
            })
          }
          placeholder={destination.type === "email" ? "name@example.com" : "#channel-name"}
          required
          type={destination.type === "email" ? "email" : "text"}
          value={configText(config, destination.type === "slack" ? "channelName" : "target", target)}
        />
      )}
      <IconButton aria-label={`Remove destination ${position}`} onClick={onRemove}>
        <XIcon />
      </IconButton>
      {email && <span className="w-full text-caption text-muted-foreground">If the account's send action asks first, each run asks you to approve the email in the agent's conversation before it is sent.</span>}
    </div>
  );
}

/**
 * An outgoing webhook. The URL is often itself a credential, so once saved it
 * is sealed on the server and only its host comes back; replacing it means
 * typing a new one.
 */
function WebhookDestinationRow({ config, position, onChange, onRemove, onRequestType }: {
  config: Record<string, unknown>;
  position: number;
  onChange: (next: Record<string, unknown>) => void;
  onRemove: () => void;
  onRequestType: (type: string) => void;
}) {
  const saved = typeof config.sealedUrl === "string" && config.sealedUrl.length > 0;
  const host = configText(config, "host");
  const format = configText(config, "format") || "auto";
  const setFormat = (value: string) => {
    const { format: _format, ...rest } = config;
    onChange(value === "auto" ? rest : { ...rest, format: value });
  };
  return (
    <div className="flex flex-wrap items-center gap-2">
      <PillSelect aria-label={`Destination ${position} service`} onValueChange={onRequestType} options={DESTINATION_TYPES} value="webhook" />
      {saved ? (
        <>
          <PillText>{`Sends to ${host}`}</PillText>
          <PillButton onClick={() => onChange({ url: "", ...(config.format ? { format: config.format } : {}) })}>Replace URL</PillButton>
        </>
      ) : (
        <PillInput
          aria-label={`Destination ${position} webhook URL`}
          autoComplete="off"
          className="min-w-56 flex-1"
          onChange={(event) => onChange({ ...config, url: event.target.value })}
          placeholder="https://hooks.example.com/..."
          required
          spellCheck={false}
          type="url"
          value={configText(config, "url")}
        />
      )}
      <PillSelect aria-label={`Destination ${position} webhook format`} onValueChange={setFormat} options={WEBHOOK_FORMATS} value={format} />
      {!saved && (
        <PillInput
          aria-label={`Destination ${position} webhook signing secret`}
          autoComplete="off"
          className="min-w-40"
          onChange={(event) => {
            const { secret: _secret, ...rest } = config;
            onChange(event.target.value ? { ...rest, secret: event.target.value } : rest);
          }}
          placeholder="whsec_... (optional)"
          type="password"
          value={configText(config, "secret")}
        />
      )}
      <IconButton aria-label={`Remove destination ${position}`} onClick={onRemove}>
        <XIcon />
      </IconButton>
      <span className="w-full text-caption text-muted-foreground">
        {saved ? "The URL is stored sealed; only its host is shown." : "Puffle posts each result here and seals the URL when you save. A signing secret adds Standard Webhooks headers."}
      </span>
    </div>
  );
}
