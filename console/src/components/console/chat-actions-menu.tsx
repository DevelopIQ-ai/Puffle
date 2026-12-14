"use client";

import type { ReactNode } from "react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  useAfterMenuClose
} from "@/components/ui/dropdown-menu";
import { useToast } from "@/components/ui/toast-indicator";
import { prefetchChatSharing } from "@/lib/console-api";
import { ArchiveIcon, ArchiveRestoreIcon, PencilIcon, ShareIcon, TrashIcon } from "@/components/ui/icons";
import { AgentPageMenuItems, type AutomationTab } from "./automation-form/detail-tabs";

/** Copies a chat's address and says so in a toast. */
export function useCopyChatLink() {
  const { showToast } = useToast();
  return (id: string) => {
    void navigator.clipboard
      ?.writeText(`${window.location.origin}/chats/${encodeURIComponent(id)}`)
      .then(() => showToast("Link copied", "success"))
      .catch(() => undefined);
  };
}

/**
 * What you do with a chat itself: rename it, share its address, or take it out
 * of the list. The sidebar's row and the chat's own top bar open this one menu
 * from their own buttons. Rename and delete are offered only when the caller
 * can do them; sharing is offered when the caller supplies an address or action.
 * An agent's conversation lists that agent's own pages and the chat's share link.
 */
export function ChatActionsMenu({
  trigger,
  sessionId,
  onRename,
  onShare,
  onDelete,
  onArchive,
  archived = false,
  onOpenAgentPage,
  align = "end",
  open,
  onOpenChange
}: {
  /** The button that opens the menu. */
  trigger: ReactNode;
  sessionId?: string;
  onRename?: () => void;
  /** Opens who the owner shares this chat with; only its owner gets it. */
  onShare?: () => void;
  onDelete?: () => void;
  /** Archives the chat out of the list, or brings it back when it is archived. */
  onArchive?: () => void;
  archived?: boolean;
  /** Opens a page of the agent this chat belongs to. */
  onOpenAgentPage?: (tab: AutomationTab) => void;
  align?: "start" | "end";
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  const copyLink = useCopyChatLink();
  // Rename and delete open a field or a dialog, and an agent page its own pane, which keep the focus.
  const { later, onCloseAutoFocus } = useAfterMenuClose();
  // The owner shares the chat with teammates; anyone else copies its address.
  const shareMenuItem = (onShare !== undefined || sessionId !== undefined) && (
    <DropdownMenuItem onSelect={onShare !== undefined ? later(onShare) : () => sessionId !== undefined && copyLink(sessionId)}>
      <ShareIcon />
      Share
    </DropdownMenuItem>
  );
  return (
    <DropdownMenu
      onOpenChange={(next) => {
        // The owner's Share opens a dialog that reads who the chat is shared with; start that read now.
        if (next && onShare !== undefined && sessionId !== undefined) prefetchChatSharing(sessionId);
        onOpenChange?.(next);
      }}
      open={open}
    >
      <DropdownMenuTrigger asChild>{trigger}</DropdownMenuTrigger>
      {/* The menu is portalled, but React still bubbles its clicks to whatever
          row holds the button, which would open the chat as well. */}
      <DropdownMenuContent align={align} className="chat-actions-menu" onClick={(event) => event.stopPropagation()} onCloseAutoFocus={onCloseAutoFocus}>
        {onOpenAgentPage !== undefined ? (
          <>
            <AgentPageMenuItems onOpen={(tab) => later(() => onOpenAgentPage(tab))()} />
            {shareMenuItem}
          </>
        ) : (
          <>
            {onRename !== undefined && (
              <DropdownMenuItem onSelect={later(onRename)}>
                <PencilIcon />
                Rename
              </DropdownMenuItem>
            )}
            {shareMenuItem}
            {onArchive !== undefined && (
              <DropdownMenuItem onSelect={onArchive}>
                {archived ? <ArchiveRestoreIcon /> : <ArchiveIcon />}
                {archived ? "Unarchive" : "Archive"}
              </DropdownMenuItem>
            )}
            {onDelete !== undefined && (
              <DropdownMenuItem onSelect={later(onDelete)} variant="destructive">
                <TrashIcon />
                Delete
              </DropdownMenuItem>
            )}
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
