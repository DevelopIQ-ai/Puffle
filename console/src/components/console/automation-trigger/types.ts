import type { ReactNode } from "react";
import type { WebhookSigningState } from "./webhook-signing";

/** What every trigger type's rows receive from the trigger editor. */
export interface TriggerViewProps {
  config: Record<string, unknown>;
  onConfigChange: (patch: Record<string, unknown>) => void;
  /** The trigger type switcher shown at the start of the first row. */
  leading: ReactNode;
  /** The remove action shown at the end of the first row, when removing is allowed. */
  trailing?: ReactNode;
  webhookUrl?: string | null;
  /** The saved agent's signing state, once its link exists. */
  webhookSigning?: WebhookSigningState | null;
}
