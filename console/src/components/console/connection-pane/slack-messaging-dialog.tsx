"use client"

import { AtSignIcon, ChatIcon } from "@/components/ui/icons"
import { cn } from "@/lib/utils"
import { ActionButton, buttonBase, buttonSizes, buttonVariants } from "@/components/ui/action-button"
import { Modal, modalFooterClassName } from "@/components/ui/modal"
import { SlackMark } from "../brand-icons"
import { AccountList, AccountRow } from "../connection-management"
import type { Channel, SlackWorkspace } from "@/lib/console-api"

/** What Puffle does once it is in a Slack workspace, shown until it is in one. */
const SLACK_ABILITIES = [
  { Icon: AtSignIcon, text: "Mention @Puffle in a channel to hand it a task" },
  { Icon: ChatIcon, text: "Message Puffle directly for anything private" },
  { Icon: ChatIcon, text: "Each thread stays one conversation, so follow-ups keep their context" },
]

export function requiresNote(channel: Pick<Channel, "requires">): string {
  return channel.requires.length > 0
    ? ` Missing server settings: ${channel.requires.join(", ")}. Ask your server administrator to configure them.`
    : ""
}

/** Puffle's own Slack bot: the workspaces it is in, or what adding it gives you. */
export function SlackMessagingDialog({ slack, canManage, disconnecting, onDisconnect, onClose }: {
  slack: Channel
  canManage: boolean
  /** The workspace being removed, while it is. */
  disconnecting: string | null
  onDisconnect: (workspace: SlackWorkspace) => void
  onClose: () => void
}) {
  const workspaces = slack.workspaces ?? []
  const connect = canManage && !slack.configured ? slack.connect : undefined
  return (
    <Modal title="Slack messaging" mark={<SlackMark />} maxWidth="md" smoothHeight bodyClassName="!pb-0" onClose={onClose}
      footer={
        <footer className={modalFooterClassName}>
          <ActionButton onClick={onClose}>Close</ActionButton>
          {connect && (
            <a className={cn(buttonBase, buttonVariants.primary, buttonSizes.md)} href={connect.href} rel="noopener noreferrer" target="_blank">
              {connect.label}
            </a>
          )}
        </footer>
      }>
      <div className="flex flex-col gap-5 py-1">
        <div className="text-body text-puffle-muted">{slack.detail}{requiresNote(slack)}</div>
        {workspaces.length > 0 ? (
          <AccountList label="Workspaces">
            {workspaces.map((workspace) => (
              <AccountRow key={workspace.id} label={workspace.name}
                details={[workspace.connected ? "Connected" : null]} warning={workspace.connected ? null : "Needs reconnecting"}>
                {workspace.canDisconnect && (
                  <ActionButton className="hover:text-destructive dark:hover:text-destructive" disabled={disconnecting === workspace.id}
                    onClick={() => onDisconnect(workspace)} size="xs" variant="text">
                    {disconnecting === workspace.id ? "Disconnecting" : "Disconnect"}
                  </ActionButton>
                )}
              </AccountRow>
            ))}
          </AccountList>
        ) : (
          <ul className="flex flex-col gap-3">
            {SLACK_ABILITIES.map(({ Icon, text }) => (
              <li key={text} className="flex items-start gap-3">
                <Icon aria-hidden className="mt-0.5 size-4 shrink-0 text-puffle-muted" />
                <span className="text-body text-puffle">{text}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </Modal>
  )
}
