"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, getEnvVariables, type EnvVariables } from "@/lib/console-api";
import { peekQuery } from "@/lib/query-cache";

/** What each refusal from the variable routes means, in words a person can act on. */
const MESSAGES: Record<string, (name?: string) => string> = {
  name_taken: (name) => (name ? `${name} already exists in this list.` : "A variable with that name already exists in this list."),
  duplicate_name: (name) => `${name ?? "A name"} appears more than once.`,
  invalid_name: (name) =>
    `${name ? `"${name}"` : "That name"} is not a valid variable name. Use letters, digits and underscores, starting with a letter or underscore.`,
  value_required: (name) => (name ? `${name} needs a value.` : "Enter a value."),
  value_too_long: (name) => `${name ?? "That value"} is too long.`,
  value_too_short: (name) => `${name ?? "That value"} is too short for Puffle to use. A value with an allowed host needs at least 8 characters.`,
  value_required_for_host: () => "Enter the value again to change where it can be sent.",
  invalid_host: (host) =>
    `${host ? `"${host}"` : "That"} is not a host Puffle can send to. Enter a domain like api.example.com, without a port or path.`,
  too_many_variables: () => "Add at most 100 variables at a time.",
  variable_limit_reached: () => "This list is full. Delete variables you no longer need first.",
  insufficient_permissions: () => "Only admins can change organization variables.",
  not_found: () => "That variable no longer exists. It may have been deleted.",
  request_answered: () => "This request was already answered.",
  request_expired: () => "This request expired. Ask Puffle to request it again.",
  fields_changed: () => "This request changed. Ask Puffle to request it again."
};

export function envVariableErrorMessage(cause: unknown): string {
  if (cause instanceof ApiError) {
    const name = typeof cause.details?.name === "string" ? cause.details.name : undefined;
    const message = MESSAGES[cause.message];
    if (message !== undefined) return message(name);
  }
  return "That did not work. Try again.";
}

/** The pane's own read of the list, and a way to read it again after a change. */
export function useEnvVariables() {
  const [variables, setVariables] = useState<EnvVariables | null>(() => peekQuery<EnvVariables>(["env-variables"]) ?? null);
  const [error, setError] = useState<string | null>(null);

  // Only the newest read may answer: the mount read can land after the one a
  // change started, now that the list is usable while it is out.
  const latestRead = useRef(0);
  const refresh = useCallback(async () => {
    const read = ++latestRead.current;
    try {
      const next = await getEnvVariables();
      if (read !== latestRead.current) return;
      setVariables(next);
      setError(null);
    } catch {
      if (read === latestRead.current) setError("Could not load environment variables.");
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  return { variables, error, refresh };
}
