"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore } from "react";
import { conversationOf } from "eve/client";
import { turns, waiting } from "eve/events";
import { NativeExecution, type ExecutionAgent, type NativeExecutionOptions } from "@/lib/native-execution";
import { nativeTranscriptMessages } from "@/lib/native-transcript";
import { questionBatchOpening } from "@/lib/question-batch";

const DRAFT_PREWARM_TTL_MS = 60_000;

type Agent = ExecutionAgent;
type Options = NativeExecutionOptions;
type Binding = { generation: number; agent: Agent };
type Seed = Pick<Agent, "data" | "conversation" | "events" | "session" | "status" | "error">;
type ExecutionState = { generation: number; seed: Seed; binding: Binding | null };
type ExecutionAction =
  | { type: "adopt"; generation: number; seed: Seed }
  | { type: "publish"; binding: Binding };

function executionSeed(options: Options): Seed {
  const conversation = conversationOf(options.nativeEvents ?? []);
  return {
    data: { messages: nativeTranscriptMessages(conversation) },
    conversation: { ...conversation, events: options.nativeEvents ?? [] },
    events: options.initialEvents ?? [],
    session: options.initialSession,
    status: "ready",
    error: undefined
  };
}

function useNativeExecution(options: Options): Agent {
  const [owner] = useState(() => new NativeExecution(options));
  owner.setOptions(options);
  const snapshot = useSyncExternalStore(owner.subscribe, owner.getSnapshot, owner.getSnapshot);
  useLayoutEffect(() => owner.observe(), [owner]);
  useEffect(() => { if (options.resume) void owner.resume().catch(() => undefined); }, [owner, options.resume]);
  return useMemo(() => ({ ...snapshot, send: owner.send, respond: owner.respond, cancel: owner.cancel,
    follow: owner.follow, resume: owner.resume, prewarm: owner.prewarm, reset: owner.reset }), [owner, snapshot]);
}

function executionReducer(state: ExecutionState, action: ExecutionAction): ExecutionState {
  if (action.type === "adopt") return { generation: action.generation, seed: action.seed, binding: null };
  const next = action.binding;
  if (next.generation !== state.generation) return state;
  const before = state.binding?.agent;
  const after = next.agent;
  if (before?.data === after.data && before.conversation === after.conversation && before.events === after.events
    && before.session === after.session && before.status === after.status && before.error === after.error) return state;
  return { ...state, binding: next };
}

/** Only this transport owner remounts when a recovered durable cursor is adopted. */
function ExecutionDriver({ generation, options, publish, isCurrent, wasRecovered }: {
  generation: number;
  options: Options;
  publish: (binding: Binding) => void;
  isCurrent: () => boolean;
  wasRecovered: () => boolean;
}) {
  const mounted = useRef(true);
  const prewarmTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      clearTimeout(prewarmTimer.current);
    };
  }, []);
  const current = () => mounted.current && isCurrent();
  const submitted = useRef(options.initialSession !== undefined || options.session !== undefined);
  const prewarmStartedAt = useRef<number | undefined>(undefined);
  const prewarmFailed = useRef(false);
  const preparedSession = useRef<Agent["session"]>(options.initialSession);
  const callbacks = useRef(options);
  callbacks.current = options;
  const visible = () => submitted.current || prewarmStartedAt.current === undefined;
  const agent = useNativeExecution({
    ...options,
    prewarm: false,
    followWhile: view => !submitted.current && prewarmStartedAt.current !== undefined
      || (options.followWhile?.(view) ?? (questionBatchOpening(view)
        || turns(view).some(turn => turn.status === "running" && waiting(view, turn.turnId)?.on !== "interaction"))),
    onEvent: event => {
      if (!current()) return;
      if (visible()) options.onEvent?.(event);
      else if (event.type === "session.completed" || event.type === "session.failed") prewarmFailed.current = true;
    },
    onError: error => {
      if (!current()) return;
      if (visible()) options.onError?.(error);
      else prewarmFailed.current = true;
    },
    onFinish: snapshot => { if (current() && visible()) options.onFinish?.(snapshot); },
    onSessionChange: session => {
      if (!current()) return;
      preparedSession.current = session;
      if (visible()) options.onSessionChange?.(session);
    },
    prepareSend: input => {
      if (!current()) throw new Error("Chat execution is reconnecting.");
      return options.prepareSend?.(input) ?? input;
    }
  });
  // Hidden preparation can leave the published binding unchanged. Send must
  // adopt the latest native session, not the snapshot from before preparation.
  const nativeAgent = useRef(agent);
  nativeAgent.current = agent;
  const initial = useRef(agent);
  const prewarm = () => {
    if (!current() || submitted.current || agent.session !== undefined || prewarmStartedAt.current !== undefined) return Promise.resolve();
    prewarmStartedAt.current = Date.now();
    prewarmTimer.current = setTimeout(() => {
      if (current() && !submitted.current) agent.reset();
    }, DRAFT_PREWARM_TTL_MS);
    return agent.prewarm().catch(error => { if (!wasRecovered()) throw error; });
  };
  useEffect(() => {
    if (!options.prewarm) return;
    const timer = setTimeout(() => { void prewarm().catch(() => undefined); }, 0);
    return () => clearTimeout(timer);
  }, [options.prewarm, agent]);
  useLayoutEffect(() => {
    if (!current()) return;
    publish({ generation, agent: {
      ...agent,
      // An empty speculative session must not navigate, rekey or clear its draft.
      get data() { return visible() ? agent.data : initial.current.data; },
      get conversation() { return visible() ? agent.conversation : initial.current.conversation; },
      get events() { return visible() ? agent.events : initial.current.events; },
      get session() { return visible() ? agent.session : undefined; },
      get status() { return visible() ? agent.status : "ready"; },
      get error() { return visible() ? agent.error : undefined; },
      prewarm,
      send: (message, input) => {
        if (!current()) throw new Error("Chat execution is reconnecting.");
        const prepared = nativeAgent.current;
        if (!submitted.current) {
          clearTimeout(prewarmTimer.current);
          const speculative = prewarmStartedAt.current !== undefined;
          const age = speculative ? Date.now() - prewarmStartedAt.current! : 0;
          // Preparation is optional. Never make Send wait for an unfinished
          // empty create, whose connection may be stalled indefinitely.
          const discard = speculative && (preparedSession.current === undefined
            || age < 0 || age >= DRAFT_PREWARM_TTL_MS
            || prewarmFailed.current || prepared.error !== undefined);
          if (discard) prepared.reset();
          submitted.current = true;
          if (speculative && !discard && preparedSession.current !== undefined) {
            callbacks.current.onSessionChange?.(preparedSession.current);
          }
        }
        return prepared.send(message, input);
      }
    } });
  }, [agent, generation, isCurrent, publish]);
  return null;
}

/** Keeps reader state and DOM outside the lifetime of Eve's mount-seeded hook. */
export function useWorkspaceExecution(options: Options, generation: number) {
  const active = useRef<Binding | null>(null);
  const workStarted = useRef<number | undefined>(undefined);
  const lifetime = useRef({ generation, version: 0, seeded: options.initialSession !== undefined || options.session !== undefined });
  if (lifetime.current.generation !== generation) {
    lifetime.current = { generation, version: lifetime.current.version + 1,
      seeded: options.initialSession !== undefined || options.session !== undefined };
  } else if (!lifetime.current.seeded && options.initialSession !== undefined
    && workStarted.current !== lifetime.current.version && active.current?.agent.session === undefined) {
    lifetime.current = { generation, version: lifetime.current.version + 1, seeded: true };
  }
  const driverGeneration = lifetime.current.version;
  const expected = useRef(driverGeneration);
  expected.current = driverGeneration;
  const [state, dispatch] = useReducer(executionReducer, { generation: driverGeneration, options }, initial => ({
    generation: initial.generation, seed: executionSeed(initial.options), binding: null
  }));
  const current = state.generation === driverGeneration ? state
    : { generation: driverGeneration, seed: executionSeed(options), binding: null };
  if (current !== state) dispatch({ type: "adopt", generation: driverGeneration, seed: current.seed });
  const binding = current.binding;
  const isCurrent = useCallback(() => expected.current === driverGeneration, [driverGeneration]);
  const wasRecovered = useCallback(() => lifetime.current.generation === generation
    && lifetime.current.version !== driverGeneration, [generation, driverGeneration]);
  const publish = useCallback((next: Binding) => {
    if (next.generation !== expected.current) return;
    active.current = next;
    dispatch({ type: "publish", binding: next });
  }, []);
  const commands = useMemo<Pick<Agent, "send" | "respond" | "cancel" | "follow" | "reset" | "resume" | "prewarm">>(() => {
    const current = () => {
      if (active.current === null || active.current.generation !== expected.current) {
        throw new Error("Chat execution is reconnecting.");
      }
      return active.current.agent;
    };
    const start = () => {
      const agent = current();
      workStarted.current = expected.current;
      return agent;
    };
    return {
      send: (message, input) => start().send(message, input),
      respond: (responses, input) => start().respond(responses, input),
      cancel: () => current().cancel(),
      follow: receipt => current().follow(receipt),
      reset: () => current().reset(),
      resume: () => start().resume(),
      prewarm: () => current().prewarm()
    };
  }, []);
  return {
    agent: { ...(binding?.agent ?? current.seed), ...commands },
    ready: binding?.generation === driverGeneration,
    driver: <ExecutionDriver key={driverGeneration} generation={driverGeneration} options={options} publish={publish} isCurrent={isCurrent} wasRecovered={wasRecovered} />
  };
}
