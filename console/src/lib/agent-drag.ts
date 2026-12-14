/**
 * An agent dragged out of the agents list. Other apps read its link; a chat in
 * this tab reads the agent and mentions it in the composer.
 */
export const AGENT_DRAG_TYPE = "application/x-puffle-agent";

export interface DraggedAgent {
  agentId: string;
  name: string;
  legacyName?: string;
}

// Drag data is unreadable until the drop, so the drop hint reads the agent from here.
let dragging: DraggedAgent | null = null;

export function draggedAgent(): DraggedAgent | null {
  return dragging;
}

/** Writes an agent onto a drag: its absolute link for anywhere, and the agent for a chat, when it can be mentioned. */
export function startAgentDrag(dataTransfer: DataTransfer, url: string, agent: DraggedAgent | null): void {
  dataTransfer.effectAllowed = "copyLink";
  dataTransfer.setData("text/uri-list", url);
  dataTransfer.setData("text/plain", url);
  if (agent !== null) dataTransfer.setData(AGENT_DRAG_TYPE, JSON.stringify(agent));
  dragging = agent;
}

export function endAgentDrag(): void {
  dragging = null;
}

export function isAgentDrag(dataTransfer: DataTransfer | null): boolean {
  return dataTransfer?.types.includes(AGENT_DRAG_TYPE) ?? false;
}

/** The agent a drop carries, or null when it carries none. */
export function readAgentDrag(dataTransfer: DataTransfer | null): DraggedAgent | null {
  try {
    const value = JSON.parse(dataTransfer?.getData(AGENT_DRAG_TYPE) || "null") as Partial<DraggedAgent> | null;
    return typeof value?.agentId === "string" && typeof value.name === "string"
      ? { agentId: value.agentId, name: value.name, ...(typeof value.legacyName === "string" ? { legacyName: value.legacyName } : {}) } : null;
  } catch {
    return null;
  }
}
