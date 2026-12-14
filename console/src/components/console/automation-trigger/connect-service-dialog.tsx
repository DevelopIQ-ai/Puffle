import type { ReactNode } from "react";
import { Modal } from "@/components/ui/modal";
import { DialogActions } from "@/components/ui/dialog-actions";
import { EmailMark, SlackMark } from "../brand-icons";

/** A destination service that needs an account connected before it can deliver. */
export type ConnectableService = "slack" | "email";

const COPY: Record<ConnectableService, { icon: ReactNode; title: string; body: string; action: string }> = {
  slack: {
    icon: <SlackMark />,
    title: "Connect Slack to post results there",
    body: "Puffle can post each run's result to a Slack channel once Slack is connected to this workspace.",
    action: "Connect Slack",
  },
  email: {
    icon: <EmailMark />,
    title: "Connect an email account to send results",
    body: "Puffle sends agent emails through an email account connected to this workspace, such as Gmail.",
    action: "Connect email",
  },
};

/**
 * Explains that a destination needs a connected account and offers to open
 * its connection in Plugins. Leaving the form discards unsaved changes, so
 * the dialog says so.
 */
export function ConnectServiceDialog({
  service,
  onConnect,
  onClose,
}: {
  service: ConnectableService | null;
  /** Opens the service's connection in Plugins. Without it only Close is offered. */
  onConnect?: (service: ConnectableService) => void;
  onClose: () => void;
}) {
  if (service === null) return null;
  const copy = COPY[service];
  return (
    <Modal
      className="sm:max-w-md"
      description={<>{copy.body}{onConnect && " You'll leave this form, so save your agent first to keep your changes."}</>}
      layout="stack"
      mark={
        <span className="flex size-9 items-center justify-center rounded-[9px] border border-[#EAEAEA] dark:border-border [&_svg]:size-5">
          {copy.icon}
        </span>
      }
      onClose={onClose}
      title={copy.title}
    >
            <DialogActions
              cancelLabel={onConnect ? "Not now" : "Close"}
              confirmLabel={onConnect ? copy.action : undefined}
              onCancel={onClose}
              onConfirm={() => {
                onClose();
                onConnect?.(service);
              }}
              tone="primary"
            />
    </Modal>
  );
}
