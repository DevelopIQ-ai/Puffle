import { ApiError } from "./console-api";

const MESSAGES: Record<string, string> = {
  agent_owner_required: "Only the agent's owner can make this change.",
  agent_editor_not_member: "Choose teammates who belong to this workspace.",
  agent_not_found: "This agent is unavailable or has been deleted.",
  agent_run_not_found: "This agent run is unavailable.",
  invalid_agent_definition: "Check the agent's name, trigger, and instructions, then try again.",
  invalid_agent_sharing: "Check the agent's sharing settings, then try again.",
  agent_definition_save_failed: "Agent could not be saved. Your changes are still here.",
  agent_temporarily_unavailable: "Agents are temporarily unavailable. Try again shortly.",
  agent_changed: "This agent was just changed somewhere else. Try again.",
  automation_owner_required: "Only the agent's owner can make this change.",
  automation_editor_not_member: "Choose teammates who belong to this workspace.",
  automation_not_found: "This agent is unavailable or has been deleted.",
  automation_run_not_found: "This agent run is unavailable.",
  invalid_automation_definition: "Check the agent's name, trigger, and instructions, then try again.",
  invalid_automation_sharing: "Check the agent's sharing settings, then try again.",
  automation_definition_save_failed: "Agent could not be saved. Your changes are still here.",
  automation_temporarily_unavailable: "Agents are temporarily unavailable. Try again shortly.",
  "automation definition not found": "This agent is unavailable or has been deleted.",
};

export function agentErrorMessage(cause: unknown, fallback: string): string {
  if (cause instanceof ApiError && cause.message === "agent_apps_setup_required") {
    const message = cause.details?.message;
    return typeof message === "string" ? message : "Connect the agent's required apps in Plugins first. Your changes are still here.";
  }
  const message = cause instanceof ApiError ? cause.message : typeof cause === "string" ? cause : null;
  if (!message) return fallback;
  if (Object.hasOwn(MESSAGES, message)) return MESSAGES[message];
  if (/^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/u.test(message)) return fallback;
  return message.replace(/\bautomations?\b/giu, word => {
    const renamed = word.toLowerCase() === "automations" ? "agents" : "agent";
    return word[0] === "A" ? `${renamed[0].toUpperCase()}${renamed.slice(1)}` : renamed;
  });
}
