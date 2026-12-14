"use client";

import { useState } from "react";
import { keepListedConversation } from "@/lib/agent-conversation";
import { agentErrorMessage } from "@/lib/agent-error-message";
import { setAgentEnabled, type Agent } from "@/lib/console-api";

/** Turns a disabled agent on with the enabled-only save, keeping what the save does not return. */
export function useTurnOnAgent(agent: Agent, onChanged: (agent: Agent) => void) {
  const [turningOn, setTurningOn] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const turnOn = async () => {
    if (turningOn) return;
    setTurningOn(true);
    setError(null);
    try {
      const saved = await setAgentEnabled(agent.agentId, true);
      onChanged({ ...keepListedConversation(saved, agent), creatorId: saved.creatorId ?? agent.creatorId });
    } catch (cause) {
      setError(agentErrorMessage(cause, "This agent could not be turned on. Try again."));
    } finally {
      setTurningOn(false);
    }
  };
  return { turnOn, turningOn, error };
}
