import { randomUUID } from "node:crypto";
import { createOpenAI } from "@ai-sdk/openai";
import { APICallError, InvalidResponseDataError } from "@ai-sdk/provider";
import { EVALUATION_MODEL_CATALOG, DECISION_MODEL_ID } from "@puffle/memory";
import { z } from "zod";
import {
  requireManagedModelBilling,
  resolveManagedOpenAIEnv,
  type ManagedModelBillingBoundary
} from "./model-routing.ts";

export const DECISION_MODEL = DECISION_MODEL_ID;
const decisionModel = EVALUATION_MODEL_CATALOG.find((entry) => entry.id === DECISION_MODEL)!;

export type DecisionQuestion =
  | {
      type: "boolean";
      instructions: string;
      criteria?: { true: string; false: string };
    }
  | {
      type: "choice";
      instructions: string;
      criteria: Record<string, string | null>;
    }
  | {
      type: "score";
      instructions: string;
      criteria: string[];
    };

export type DecisionAnswer =
  | { type: "boolean"; probability: number }
  | { type: "choice"; choice: string; probabilities?: Record<string, number> }
  | { type: "score"; score: number; probabilities?: Record<string, number> };

export interface DecisionResult {
  answers: Record<string, DecisionAnswer>;
  usage?: { inputTokens?: number; outputTokens?: number };
}

export class DecisionError extends Error {
  constructor(message: string, readonly statusCode?: number) {
    super(message);
    this.name = "DecisionError";
  }
}

const answerSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("boolean"),
    probability: z.number()
  }),
  z.object({
    type: z.literal("choice"),
    choice: z.string(),
    probabilities: z.record(z.string(), z.number().finite().min(0).max(1)).optional()
  }),
  z.object({
    type: z.literal("score"),
    score: z.number(),
    probabilities: z.record(z.string(), z.number().finite().min(0).max(1)).optional()
  })
]);

const responseSchema = z.object({
  answers: z.record(z.string(), answerSchema),
  usage: z.object({
    inputTokens: z.number().optional(),
    outputTokens: z.number().optional()
  }).optional()
});

export function decisionsConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return resolveManagedOpenAIEnv(env) !== undefined;
}

function failureOutcome(cause: unknown): string {
  if (cause instanceof Error && /abort|timeout/u.test(cause.message)) return "aborted";
  if (cause instanceof DecisionError && cause.statusCode !== undefined) return "http_error";
  if (cause instanceof DecisionError && /unreadable|does not match/u.test(cause.message)) return "malformed";
  return "error";
}

function validScoreProbabilityKey(criteria: string[], key: string): boolean {
  if (criteria.includes(key)) return true;
  const index = Number(key);
  return Number.isInteger(index) && index >= 0 && index < criteria.length;
}

export async function evaluateDecisions(
  input: {
    orgId: string;
    state: string | Record<string, unknown> | unknown[];
    questions: Record<string, DecisionQuestion>;
    signal?: AbortSignal;
    actionId?: string;
  },
  dependencies: {
    fetch?: typeof globalThis.fetch;
    env?: NodeJS.ProcessEnv;
    billing?: ManagedModelBillingBoundary;
  } = {}
): Promise<DecisionResult> {
  const env = dependencies.env ?? process.env;
  const openai = resolveManagedOpenAIEnv(env);
  if (openai === undefined) throw new DecisionError("OpenAI classification is not configured");
  const billing = dependencies.billing ?? requireManagedModelBilling();
  const actionId = input.actionId ?? randomUUID();
  const contextTokens = BigInt(decisionModel.contextWindow);
  const maxOutputTokens = BigInt(decisionModel.maxOutputTokens);
  const authorization = await billing.authorize({
    orgId: input.orgId,
    actionId,
    requestedModel: DECISION_MODEL,
    contextTokens,
    maxOutputTokens
  });
  if (!authorization.authorized) {
    throw new DecisionError("organization billing is paused or out of credit");
  }

  try {
    const timeout = AbortSignal.timeout(30_000);
    const signal = input.signal === undefined ? timeout : AbortSignal.any([input.signal, timeout]);
    const fetchImpl = dependencies.fetch ?? globalThis.fetch;
    let body: unknown;
    try {
      body = await createOpenAI({
        apiKey: openai.apiKey,
        baseURL: openai.baseUrl,
        fetch: fetchImpl
      }).decisionModel(DECISION_MODEL.slice("openai/".length)).doDecide({
        state: [{ type: "text", text: typeof input.state === "string" ? input.state : JSON.stringify(input.state) }],
        questions: input.questions,
        abortSignal: signal,
        headers: { "x-puffle-tenant": input.orgId }
      });
    } catch (cause) {
      if (InvalidResponseDataError.isInstance(cause) || (APICallError.isInstance(cause) && cause.statusCode === 200)) {
        throw new DecisionError("classifier returned an unreadable answer");
      }
      throw new DecisionError(cause instanceof Error ? cause.message : "classifier request failed", APICallError.isInstance(cause) ? cause.statusCode : undefined);
    }
    const parsed = responseSchema.safeParse(body);
    if (!parsed.success) throw new DecisionError("classifier returned an unreadable answer");
    const answers: Record<string, DecisionAnswer> = {};
    for (const [question, specification] of Object.entries(input.questions)) {
      const answer = parsed.data.answers[question];
      if (answer === undefined || answer.type !== specification.type) {
        throw new DecisionError("classifier returned an answer that does not match the questions");
      }
      if (specification.type === "boolean") {
        if (answer.type !== "boolean" || answer.probability < 0 || answer.probability > 1) {
          throw new DecisionError("classifier returned an answer that does not match the questions");
        }
      } else if (specification.type === "choice") {
        if (
          answer.type !== "choice" ||
          !Object.hasOwn(specification.criteria, answer.choice) ||
          Object.keys(answer.probabilities ?? {}).some((option) => !Object.hasOwn(specification.criteria, option))
        ) {
          throw new DecisionError("classifier returned an answer that does not match the questions");
        }
      } else if (
        answer.type !== "score" ||
        answer.score < 0 ||
        answer.score > specification.criteria.length - 1 ||
        Object.keys(answer.probabilities ?? {}).some((criterion) => !validScoreProbabilityKey(specification.criteria, criterion))
      ) {
        throw new DecisionError("classifier returned an answer that does not match the questions");
      }
      answers[question] = answer;
    }
    const result = { ...parsed.data, answers };
    if (typeof result.usage?.inputTokens === "number") {
      await billing.settle({
        orgId: input.orgId,
        actionId,
        requestedModel: DECISION_MODEL,
        servedModel: DECISION_MODEL,
        metering: {
          inputTokens: Math.max(0, Math.min(result.usage.inputTokens, Number(contextTokens))),
          outputTokens: result.usage.outputTokens ?? 0
        },
        outcome: "completed",
        decision: authorization.decision,
        contextTokens,
        maxOutputTokens
      });
    } else {
      await billing.markUnpriced({
        orgId: input.orgId,
        actionId,
        requestedModel: DECISION_MODEL,
        reason: "OpenAI omitted usage",
        decision: authorization.decision,
        contextTokens,
        maxOutputTokens
      });
    }
    return result;
  } catch (cause) {
    if (input.signal?.aborted) {
      await billing.settle({
        orgId: input.orgId,
        actionId,
        requestedModel: DECISION_MODEL,
        servedModel: DECISION_MODEL,
        metering: undefined,
        outcome: "cancelled",
        decision: authorization.decision,
        contextTokens,
        maxOutputTokens
      });
    } else {
      await billing.refund({
        orgId: input.orgId,
        actionId,
        outcome: failureOutcome(cause),
        decision: authorization.decision
      });
    }
    throw cause;
  }
}
