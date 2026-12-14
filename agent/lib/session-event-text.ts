import { parts, type SessionView, type UserPart } from "eve/events";

export function userMessageText(content: readonly UserPart[]): string {
  return content.filter(part => part.kind === "text").map(part => part.text).join("\n");
}

export function modelMessageText(view: SessionView, turnId: string, runId?: string): string | undefined {
  const content = parts(view, { turnId, kind: "text", ...(runId === undefined ? {} : { runId }) })
    .filter(part => part.runId === runId);
  if (content.some(part => typeof part.value !== "string")) return undefined;
  return content.map(part => part.value).join("");
}
