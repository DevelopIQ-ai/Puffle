export const CHANNEL_CAPABILITIES = [
  { id: "web", name: "Console chat", kind: "conversation", liveState: "available" },
  { id: "slack", name: "Slack", kind: "conversation", liveState: "system-info" },
  { id: "agents", name: "Agents", kind: "internal", liveState: "available" },
  { id: "mcp", name: "MCP (other assistants)", kind: "conversation", liveState: "available" },
  { id: "whatsapp", name: "WhatsApp (the person's own self-chat, or /puffle in their other chats)", kind: "conversation", liveState: "available" }
] as const;

/** Runtime filenames mapped to their customer-facing channel ids. */
export const RUNTIME_CHANNEL_FILES = {
  eve: "web",
  slack: "slack",
  "automation-definitions": "agents",
  mcp: "mcp",
  whatsapp: "whatsapp"
} as const;
