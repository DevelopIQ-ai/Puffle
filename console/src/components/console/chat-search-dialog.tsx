"use client";

import { Command } from "cmdk";
import { useEffect, useState, type KeyboardEvent } from "react";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { ChatIcon, SearchIcon } from "@/components/ui/icons";
import { ShortcutKeys } from "@/components/ui/shortcut-keys";
import { listChats, type ChatListView, type ChatSummary } from "@/lib/console-api";
import { KEYBOARD_SHORTCUTS, matchesShortcut, shortcutPlatform } from "@/lib/keyboard-shortcuts";
import { chatLastActivity, shortRelativeTime } from "@/lib/relative-time";
import { matchingCommands, type ConsoleCommand, type ConsoleCommandGroup } from "./console-commands";

const SEARCH_DELAY_MS = 150;
const RESULT_LIMIT = 20;
const RECENT_LIMIT = 8;

export interface ChatSearchDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Whose chats it searches, as the sidebar's chat scope does. */
  view: ChatListView;
  onSelectChat: (chat: ChatSummary) => void;
  /** The actions and pages it lists beside the chats, filtered by the same query. */
  commands: readonly ConsoleCommand[];
}

/**
 * Cmd+K's search: actions, pages, and the recent chats while it is empty, and
 * the ones matching what was typed after, chats by the same server search as Recents.
 */
export function ChatSearchDialog({ open, onOpenChange, view, onSelectChat, commands }: ChatSearchDialogProps) {
  const [query, setQuery] = useState("");
  const [found, setFound] = useState<{ query: string; view: ChatListView; chats: ChatSummary[] } | null>(null);
  const [failedQuery, setFailedQuery] = useState<string | null>(null);
  const trimmed = query.trim();

  useEffect(() => {
    if (!open) return;
    let active = true;
    const timer = window.setTimeout(() => {
      listChats(trimmed, view, trimmed === "" ? RECENT_LIMIT : RESULT_LIMIT).then((chats) => {
        if (!active) return;
        setFailedQuery(null);
        setFound({ query: trimmed, view, chats });
      }, () => {
        if (active) setFailedQuery(trimmed);
      });
    }, trimmed === "" ? 0 : SEARCH_DELAY_MS);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [open, trimmed, view]);

  const setOpen = (next: boolean) => {
    if (!next) setQuery("");
    onOpenChange(next);
  };
  const choose = (action: () => void) => {
    setOpen(false);
    action();
  };
  // The open dialog keeps the page's shortcuts quiet, so it answers Cmd+K itself.
  const closeOnShortcut = (event: KeyboardEvent) => {
    if (!matchesShortcut(event.nativeEvent, KEYBOARD_SHORTCUTS.searchChats, shortcutPlatform(navigator))) return;
    event.preventDefault();
    setOpen(false);
  };

  const current = found !== null && found.view === view ? found : null;
  const settled = current !== null && current.query === trimmed;
  const chats = current?.chats ?? [];
  const shown = matchingCommands(commands, trimmed);

  const commandGroup = (group: ConsoleCommandGroup) => {
    const rows = shown.filter((command) => command.group === group);
    if (rows.length === 0) return null;
    return (
      <Command.Group heading={group} key={group}>
        {rows.map((command) => {
          const Icon = command.Icon;
          return (
            <Command.Item key={command.id} onSelect={() => choose(command.run)} value={`command:${command.id}`}>
              <Icon aria-hidden="true" className="chat-search-item-icon" />
              <span className="chat-search-item-title">{command.label}</span>
              {command.shortcut !== undefined ? (
                <ShortcutKeys className="chat-search-item-meta" shortcut={command.shortcut} />
              ) : command.hint !== undefined ? (
                <span className="chat-search-item-meta">{command.hint}</span>
              ) : null}
            </Command.Item>
          );
        })}
      </Command.Group>
    );
  };

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent className="modal-plain chat-search-dialog translate-y-0" showCloseButton={false}>
        <DialogTitle className="sr-only">Search chats</DialogTitle>
        <DialogDescription className="sr-only">Find a chat by what was said in it, a page, or an action, then open it.</DialogDescription>
        <Command className="chat-search" label="Search chats" loop shouldFilter={false} onKeyDown={closeOnShortcut}>
          <div className="chat-search-input">
            <SearchIcon aria-hidden="true" className="chat-search-input-icon" />
            <Command.Input
              aria-label="Search chats"
              maxLength={200}
              onValueChange={setQuery}
              placeholder="Search chats, pages, and actions"
              value={query}
            />
            <kbd className="chat-search-esc">Esc</kbd>
          </div>
          <Command.List aria-label="Results" className="chat-search-list">
            {commandGroup("Actions")}
            {trimmed !== "" && commandGroup("Go to")}
            {chats.length > 0 && (
              // An earlier search's chats stay in view while the new one loads, but
              // cannot be picked, so Enter never opens a chat the query no longer matches.
              <Command.Group aria-busy={!settled} heading={trimmed === "" ? "Recent chats" : "Chats"}>
                {chats.map((chat) => {
                  const title = chat.title ?? "New chat";
                  return (
                    <Command.Item
                      disabled={!settled}
                      key={chat.conversationKey}
                      onSelect={() => choose(() => onSelectChat(chat))}
                      value={chat.conversationKey}
                    >
                      <ChatIcon aria-hidden="true" className="chat-search-item-icon" />
                      <span className="chat-search-item-text">
                        <span className="chat-search-item-title">{title}</span>
                        {chat.lastMessagePreview !== null && (
                          <span className="chat-search-item-preview">{chat.lastMessagePreview}</span>
                        )}
                      </span>
                      <span className="chat-search-item-meta">{shortRelativeTime(chatLastActivity(chat))}</span>
                    </Command.Item>
                  );
                })}
              </Command.Group>
            )}
            {failedQuery === trimmed ? (
              <p className="chat-search-state" role="alert">Search is unavailable right now. Try again in a moment.</p>
            ) : !settled && chats.length === 0 ? (
              <p className="chat-search-state" role="status">Searching chats…</p>
            ) : settled && chats.length === 0 && shown.length === 0 ? (
              <p className="chat-search-state" role="status">
                {trimmed === "" ? "No chats yet." : `Nothing matches “${trimmed}”.`}
              </p>
            ) : null}
            {trimmed === "" && commandGroup("Go to")}
          </Command.List>
          <div className="chat-search-footer" aria-hidden="true">
            <span>↑↓ to navigate</span>
            <span>↵ to open</span>
            <span>Esc to close</span>
          </div>
        </Command>
      </DialogContent>
    </Dialog>
  );
}
