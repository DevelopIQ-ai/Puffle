import type { ModelMessage } from "ai";

/** Eve uses user-role messages for both human input and runtime context. */
export function isHumanUserMessage(message: ModelMessage): message is ModelMessage & { role: "user" } {
  if (message.role !== "user") return false;
  const kind = Reflect.get(message, "kind");
  return kind === undefined || kind === "user";
}
