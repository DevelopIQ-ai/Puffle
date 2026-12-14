/**
 * Typed semantic decisions through the deployment's direct OpenAI key.
 *
 * The decision model does not generate text: it reads a state and answers typed yes/no
 * questions about it with a probability. That makes it the right tool for the
 * handful of places where we have to guess what a person *means* from a
 * sentence (is this a request to connect, to cancel the browser, an injection
 * attempt) instead of checking the shape of a string, which stays regex.
 *
 * Every caller degrades to its deterministic regex when OpenAI is not
 * configured, times out, or answers with anything unexpected, so a provider
 * outage never changes tool availability or blocks a write.
 */

export const DECISION_MODEL_ID = "openai/gpt-6-luna";
const DEFAULT_OPENAI_BASE_URL = "https://api.openai.com/v1";
const DEFAULT_TIMEOUT_MS = 2_500;
const CACHE_LIMIT = 512;

export interface DecisionEnv {
  apiKey: string;
  baseUrl: string;
}

export function resolveDecisionsEnv(env: NodeJS.ProcessEnv = process.env): DecisionEnv | undefined {
  // Honor the retired setting until existing deployments migrate their configuration.
  if (env.PUFFLE_MOCK_MODEL === "1" || env.PUFFLE_DISABLE_CLASSIFICATION === "1" || env.PUFFLE_DISABLE_JEV === "1") return undefined;
  const apiKey = env.OPENAI_API_KEY?.trim();
  if (!apiKey) return undefined;
  const baseUrl = (env.OPENAI_BASE_URL?.trim() || DEFAULT_OPENAI_BASE_URL).replace(/\/+$/u, "");
  return { apiKey, baseUrl };
}

export type DecisionState = string | Record<string, unknown>;

/** Probability in [0, 1] that each question is true of the state, keyed by question name. */
export type DecisionAnswers<K extends string> = Record<K, number>;

interface DecisionResponse {
  answers?: { type?: unknown; name?: unknown; probability?: unknown }[];
}

const cache = new Map<string, Promise<DecisionAnswers<string> | undefined>>();

function remember(key: string, value: Promise<DecisionAnswers<string> | undefined>): void {
  if (cache.size >= CACHE_LIMIT) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, value);
}

export interface AskDecisionsOptions {
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  fetch?: typeof fetch;
  /** Caller's own deadline; aborting it gives up on the answer like a timeout does. */
  signal?: AbortSignal;
}

/**
 * Asks OpenAI one or more boolean questions about a state. Resolves to `undefined`
 * whenever an answer could not be obtained; callers must treat that as "use the
 * deterministic path", never as "no".
 */
export async function askDecisions<K extends string>(
  state: DecisionState,
  questions: Record<K, string>,
  options: AskDecisionsOptions = {}
): Promise<DecisionAnswers<K> | undefined> {
  const env = resolveDecisionsEnv(options.env);
  if (!env) return undefined;
  const names = Object.keys(questions) as K[];
  if (names.length === 0) return undefined;

  const body = JSON.stringify({
    model: DECISION_MODEL_ID.slice("openai/".length),
    input: [{ role: "user", content: [{ type: "input_text", text: typeof state === "string" ? state : JSON.stringify(state) }] }],
    questions: names.map((name) => ({ type: "predicate", name, instructions: questions[name] }))
  });
  const key = `${env.baseUrl}\n${body}`;
  let request = cache.get(key);
  if (!request) {
    request = evaluate(env, body, options).catch((): undefined => undefined);
    remember(key, request);
  }
  const outcome = await untilAborted(request, options.signal);
  if (outcome === "aborted") return undefined;
  const answers = outcome;
  if (!answers) cache.delete(key);
  else if (names.some((name) => typeof answers[name] !== "number")) {
    cache.delete(key);
    return undefined;
  }
  return answers as DecisionAnswers<K> | undefined;
}

/**
 * One in-flight request may serve several callers, so a caller's own signal
 * never aborts the shared request: it only stops that caller waiting for it.
 */
function untilAborted<T>(request: Promise<T | undefined>, signal: AbortSignal | undefined): Promise<T | undefined | "aborted"> {
  if (!signal) return request;
  if (signal.aborted) return Promise.resolve("aborted");
  return new Promise((resolve) => {
    const onAbort = () => resolve("aborted");
    signal.addEventListener("abort", onAbort, { once: true });
    request.then(resolve, () => resolve(undefined)).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

async function evaluate(env: DecisionEnv, body: string, options: AskDecisionsOptions): Promise<DecisionAnswers<string> | undefined> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  try {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      authorization: `Bearer ${env.apiKey}`
    };
    const doFetch = options.fetch ?? fetch;
    const response = await doFetch(`${env.baseUrl}/decisions`, { method: "POST", headers, body, signal: controller.signal });
    if (!response.ok) return undefined;
    const payload = (await response.json()) as DecisionResponse;
    if (!payload || !Array.isArray(payload.answers)) return undefined;
    const requested = JSON.parse(body) as { questions: { name: string }[] };
    const names = new Set(requested.questions.map((question) => question.name));
    if (payload.answers.length !== names.size) return undefined;
    const answers: Record<string, number> = {};
    for (const answer of payload.answers) {
      const name = answer?.name;
      const probability = answer?.probability;
      if (answer?.type !== "predicate" || typeof name !== "string" || !names.delete(name)) return undefined;
      if (typeof probability !== "number" || !Number.isFinite(probability) || probability < 0 || probability > 1) return undefined;
      answers[name] = probability;
    }
    return answers;
  } finally {
    clearTimeout(timer);
  }
}

/** Test seam: forgets memoized answers. */
export function resetDecisionsCache(): void {
  cache.clear();
}
