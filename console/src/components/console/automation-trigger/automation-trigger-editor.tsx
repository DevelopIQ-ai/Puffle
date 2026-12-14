import type { ComponentType } from "react";
import type { WebhookSigningState } from "./webhook-signing";
import { PillText } from "@/components/ui/pill-controls";
import { type AutomationEditor } from "@/lib/automation-editor";
import type { ConnectableService } from "./connect-service-dialog";
import { OutputDestinations } from "./output-destinations";
import { ScheduleTrigger } from "./schedule-trigger";
import { TriggerCard, TriggerRemoveButton, TriggerRow } from "./trigger-card";
import { AddTriggerMenu, TriggerTypeSelect } from "./trigger-type-select";
import type { TriggerViewProps } from "./types";
import { useDestinationAccounts } from "./use-destination-inventory";
import { WebhookTrigger } from "./webhook-trigger";

/** Each trigger type's rows. Add a type here to make it editable. */
const TRIGGER_VIEWS: Record<string, ComponentType<TriggerViewProps>> = {
  manual: ManualTrigger,
  schedule: ScheduleTrigger,
  webhook: WebhookTrigger,
  drive: DriveTrigger,
};

function ManualTrigger({ leading, trailing }: TriggerViewProps) {
  return (
    <TriggerRow icon={leading} trailing={trailing}>
      <PillText>Runs when you @mention this agent in chat or click Run now.</PillText>
    </TriggerRow>
  );
}

/** Puffle picks the drive in chat; only the type can change here. */
function DriveTrigger({ leading, trailing }: TriggerViewProps) {
  return (
    <TriggerRow icon={leading} trailing={trailing}>
      <PillText>Runs when a file is added to the drive Puffle chose.</PillText>
    </TriggerRow>
  );
}

/** The starting configuration when someone switches to a trigger type. */
function defaultTriggerConfig(type: string, timezone: string): Record<string, unknown> {
  if (type === "schedule") return { cron: "0 9 * * *", timezone };
  return {};
}

/** The timezone a new schedule starts in: the saved one, or the browser's own. */
function defaultTimezone(config: Record<string, unknown>): string {
  if (typeof config.timezone === "string") return config.timezone;
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

type TriggerValue = Pick<AutomationEditor, "trigger" | "destinations">;

/**
 * The trigger card: what starts the automation on the first row, then where
 * each run's result is delivered.
 */
export function AutomationTriggerEditor({
  value,
  onChange,
  removable,
  webhookUrl,
  webhookSigning,
  onConnectService,
  allowPersonalEmailAccounts = false,
  onEmailAccountRequiredChange,
}: {
  value: TriggerValue;
  onChange: (patch: Partial<TriggerValue>) => void;
  /** Whether the trigger can be taken away again, which only a new automation allows. */
  removable: boolean;
  webhookUrl?: string | null;
  webhookSigning?: WebhookSigningState | null;
  /** Opens a destination service's connection in Plugins. */
  onConnectService?: (service: ConnectableService) => void;
  allowPersonalEmailAccounts?: boolean | null;
  onEmailAccountRequiredChange?: (required: boolean) => void;
}) {
  // Start loading destination accounts with the form, before a trigger is added.
  const inventory = useDestinationAccounts(allowPersonalEmailAccounts);
  const { trigger } = value;
  const config =
    trigger.config && typeof trigger.config === "object" ? (trigger.config as Record<string, unknown>) : {};
  const timezone = typeof config.timezone === "string" ? config.timezone : "UTC";

  if (!trigger.type) {
    return (
      <TriggerCard>
        <TriggerRow>
          <AddTriggerMenu
            onSelect={(type) =>
              onChange({ trigger: { type, version: 1, config: defaultTriggerConfig(type, defaultTimezone(config)) } })
            }
          />
          <PillText>Runs on demand, on a schedule, or from a trigger link.</PillText>
        </TriggerRow>
      </TriggerCard>
    );
  }

  const View = TRIGGER_VIEWS[trigger.type];
  const leading = (
    <TriggerTypeSelect
      onTypeChange={(type) =>
        onChange({ trigger: { type, version: 1, config: defaultTriggerConfig(type, timezone) } })
      }
      type={trigger.type}
    />
  );
  const trailing = removable ? (
    <TriggerRemoveButton label="Remove trigger" onClick={() => onChange({ trigger: { ...trigger, type: "" } })} />
  ) : undefined;

  return (
    <TriggerCard>
      {View ? (
        <View
          config={config}
          leading={leading}
          onConfigChange={(patch) => onChange({ trigger: { ...trigger, config: { ...config, ...patch } } })}
          trailing={trailing}
          webhookUrl={webhookUrl}
          webhookSigning={webhookSigning}
        />
      ) : (
        <TriggerRow icon={leading} trailing={trailing}>
          <PillText>This trigger type can only be changed by Puffle.</PillText>
        </TriggerRow>
      )}
      <OutputDestinations
        destinations={value.destinations}
        inventory={inventory}
        onChange={(destinations) => onChange({ destinations })}
        onConnect={onConnectService}
        onEmailAccountRequiredChange={onEmailAccountRequiredChange}
      />
    </TriggerCard>
  );
}
