import { MicroText } from "@/components/ui/typography";
import { CopyValue } from "../connection-setup-note";

/**
 * An agent's trigger link, as the person pastes it into the app that sends to
 * it: masked until shown, copied whole, with the one warning that matters. The
 * agent page and chat's setup card both show it, so they read alike.
 */
export function TriggerLinkField({ link }: { link: string }) {
  return (
    <div className="flex flex-col gap-1.5">
      <CopyValue label="trigger link" secret value={link} />
      <MicroText>Keep this private. Anyone with this link can start this agent.</MicroText>
    </div>
  );
}
