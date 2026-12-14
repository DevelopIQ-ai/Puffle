import { PillInput, PillText } from "@/components/ui/pill-controls";
import { MutedText } from "@/components/ui/typography";
import { configText } from "@/lib/automation-editor";
import { TriggerRow } from "./trigger-card";
import { TriggerLinkField } from "./trigger-link-field";
import { WebhookSigning } from "./webhook-signing";
import type { TriggerViewProps } from "./types";

/**
 * Setting up a trigger link: what starts the agent, in words people read in
 * the agents list, then the link to paste into the app that sends to it. The
 * words never change when the agent runs. The link itself is the same one the
 * automation has always had, hidden behind a reveal and copied whole. It only
 * exists once the automation is saved, so before that the panel says so.
 */
export function WebhookTrigger({ config, onConfigChange, leading, trailing, webhookUrl, webhookSigning }: TriggerViewProps) {
  return (
    <>
      <TriggerRow icon={leading} trailing={trailing}>
        <PillText>Runs when</PillText>
        <PillInput
          aria-label="Runs when"
          className="w-72"
          maxLength={120}
          // An emptied field leaves nothing behind, so it reads as unchanged.
          onChange={(event) => onConfigChange({ when: event.target.value || undefined })}
          placeholder="a Granola standup note is ready"
          title="What starts this agent, as people read it in the agents list."
          value={configText(config, "when")}
        />
      </TriggerRow>
      <div className="flex flex-col gap-3 px-3 py-3">
        {webhookUrl
          ? <TriggerLinkField link={webhookUrl} />
          : <MutedText>You get the link to paste once you save this agent.</MutedText>}
        {webhookUrl && webhookSigning && <WebhookSigning {...webhookSigning} />}
      </div>
    </>
  );
}
