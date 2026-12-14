/**
 * The gate in front of the memory extractor. Most turns teach nothing, and
 * asking the chat model to read the notes and say so costs a full model call
 * each time. The decision model answers one typed question about the turn:
 * does it state anything that will still matter next week? Only turns that
 * clear the bar reach the extractor.
 *
 * The gate never writes and never sees memory; it is shown the turn and the
 * earlier turns only. When it is not configured, times out, or answers with
 * anything but a probability, the extractor runs as if there were no gate, so
 * a classifier outage can only cost money, never a fact.
 */

import { askDecisions, DECISION_MODEL_ID, resolveDecisionsEnv } from "@puffle/memory";

export const MEMORY_GATE_MODEL = DECISION_MODEL_ID;
/**
 * Turns whose "durable" probability is below this are not extracted. Set low
 * on purpose: chatter scores well under 0.2 and a half-said fact around 0.5,
 * and a turn wrongly skipped here is only recovered if someone says it again,
 * while a turn wrongly let through costs one cheap extractor call.
 */
export const MEMORY_GATE_THRESHOLD = 0.3;
const GATE_TIMEOUT_MS = 3_000;

export const MEMORY_GATE_QUESTION =
  "The user states a fact, preference, decision, correction, or standing instruction about their work, a person, an integration, or an agent that will still be relevant next week and should be remembered. One-off task requests, questions, small talk, guesses, and secrets do not count.";

export const CONNECTOR_MEMORY_QUESTION =
  "The completed connector work taught a reusable workflow, stable workspace mapping, convention, correction, or decision that would materially help with a similar task next week. A successful call, one-off result, temporary status, returned list, identifier, or task completion by itself does not count.";

export const CONNECTOR_MEMORY_THRESHOLD = 0.65;

export interface GateVerdict {
  /** `extract` and `skip` are the classifier's call; `open` means it did not answer and the extractor runs anyway. */
  decision: "extract" | "skip" | "open";
  /** Probability the turn holds something durable, when the classifier answered. */
  durable?: number;
  /** Probability connector activity taught a reusable workflow, when one was observed. */
  reusableConnectorLearning?: number;
  reason: string;
}

export type Gate = (input: {
  transcript: string;
  context: string;
  /** Safe runtime evidence, separate from untrusted provider output. */
  pluginActivity?: readonly { integration?: string; owner?: "org" | "user"; action: string }[];
  abortSignal?: AbortSignal;
}) => Promise<GateVerdict>;

/** What the classifier is shown: the turn, framed by the earlier turns when there are any. */
export function memoryGateState(transcript: string, context: string): string {
  return context.length > 0 ? `<earlier_turns>\n${context}\n</earlier_turns>\n<turn>\n${transcript}\n</turn>` : transcript;
}

const gateWithDecisions: Gate = async ({ transcript, context, pluginActivity = [], abortSignal }) => {
  if (resolveDecisionsEnv() === undefined) return { decision: "open", reason: "gate not configured" };
  const activity = pluginActivity.length === 0 ? "" : `\n<trusted_plugin_activity>\n${pluginActivity.map(item =>
    `- integration: ${item.integration ?? "unknown"}; owner: ${item.owner ?? "unknown"}; action: ${item.action}`).join("\n")}\n</trusted_plugin_activity>`;
  const state = `${memoryGateState(transcript, context)}${activity}`;
  const options = {
    timeoutMs: GATE_TIMEOUT_MS,
    signal: abortSignal
  };
  if (pluginActivity.length === 0) {
    const answers = await askDecisions(state, { durable: MEMORY_GATE_QUESTION }, options);
    if (answers === undefined) return { decision: "open", reason: "gate unavailable" };
    return durableVerdict(answers.durable);
  }
  const answers = await askDecisions(state, {
    durable: MEMORY_GATE_QUESTION,
    reusableConnectorLearning: CONNECTOR_MEMORY_QUESTION
  }, options);
  if (answers === undefined) return { decision: "open", reason: "gate unavailable" };
  const reusable = answers.reusableConnectorLearning;
  if (reusable >= CONNECTOR_MEMORY_THRESHOLD) {
    return {
      decision: "extract",
      durable: answers.durable,
      reusableConnectorLearning: reusable,
      reason: `reusable connector learning (${reusable.toFixed(2)})`
    };
  }
  return {
    ...durableVerdict(answers.durable),
    reusableConnectorLearning: reusable
  };
};

function durableVerdict(durable: number): GateVerdict {
  return durable >= MEMORY_GATE_THRESHOLD
    ? { decision: "extract", durable, reason: `durable ${durable.toFixed(2)}` }
    : { decision: "skip", durable, reason: `nothing durable (${durable.toFixed(2)})` };
}

/** The classifier call behind the gate, replaceable in tests that must not reach the network. */
export const gate: { check: Gate } = { check: gateWithDecisions };
