/** The chat's own `/` commands: each one acts in the console and never becomes a turn. */
export type ChatCommandId =
  | "plugins"
  | "new"
  | "rename"
  | "agent"
  | "run"
  | "instructions"
  | "memory"
  | "drive"
  | "computer"
  | "browser"
  | "invite"
  | "usage"
  | "env";

/** Where a command sits in the `/` menu. */
export type ChatCommandGroup = "actions" | "pages" | "computer";

export interface ChatCommand {
  readonly id: ChatCommandId;
  readonly name: string;
  readonly description: string;
  readonly group: ChatCommandGroup;
  /** Written into the draft in place of the command, for one that hands over to another menu. */
  readonly insert?: string;
}

export const CHAT_COMMAND_GROUP_LABELS: Record<ChatCommandGroup | "skills", string> = {
  actions: "Actions",
  pages: "Go to",
  computer: "Computer",
  skills: "Skills"
};

const CHAT_COMMANDS: readonly ChatCommand[] = [
  { id: "plugins", name: "Plugins", description: "Browse and connect plugins", group: "actions" },
  { id: "new", name: "New chat", description: "Start a new chat", group: "actions" },
  { id: "rename", name: "Rename", description: "Rename this chat", group: "actions" },
  { id: "agent", name: "Agent", description: "Hand this chat to an agent", group: "actions", insert: "@" },
  { id: "run", name: "Run", description: "Run an agent now", group: "actions" },
  { id: "instructions", name: "Instructions", description: "Edit workspace instructions", group: "pages" },
  { id: "memory", name: "Memory", description: "Browse what Puffle remembers", group: "pages" },
  { id: "drive", name: "Drives", description: "Open your files and drives", group: "pages" },
  { id: "invite", name: "Invite", description: "Invite people to this workspace", group: "pages" },
  { id: "usage", name: "Usage", description: "See credits and usage", group: "pages" },
  { id: "env", name: "Environment", description: "Manage environment variables", group: "pages" },
  { id: "computer", name: "Computer", description: "Open the computer", group: "computer" },
  { id: "browser", name: "Browser", description: "Open the browser", group: "computer" }
];

/** The commands this chat can run right now; a command with nothing to act on is left out. */
export function chatCommands(available: { readonly rename: boolean; readonly computer: boolean }): readonly ChatCommand[] {
  return CHAT_COMMANDS.filter((command) =>
    (command.id !== "rename" || available.rename) &&
    (command.group !== "computer" || available.computer));
}

/**
 * Typing narrows by the start of the word a member types, `/env`, or of the
 * name the menu shows. A command acts the moment it is picked, so it is only
 * offered for a slash that opens the draft: `/drive` later in a sentence is
 * text the member means to send.
 */
export function matchChatCommands(commands: readonly ChatCommand[], query: string, startsDraft: boolean): readonly ChatCommand[] {
  if (!startsDraft) return [];
  const normalized = query.trim().toLowerCase();
  if (normalized === "") return commands;
  return commands.filter((command) => command.id.startsWith(normalized) || command.name.toLowerCase().startsWith(normalized));
}
