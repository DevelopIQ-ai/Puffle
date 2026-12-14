import type { DrawnRows } from "./historical-transcript";

// One display lifecycle owns both row order and steering placement. Persist
// identities and positions only; conversation content stays in the chat log.

export type FirstPlacement = { readonly kind: "inline"; readonly answerKey: string } | { readonly kind: "row" };

const STORAGE_KEY = "puffle:first-placements:v1";
const CHAT_LIMIT = 20;
const PLACEMENT_LIMIT = 100;
const ROW_ALIAS_LIMIT = 3_000;

type Stored = [chatKey: string, placements: [rowKey: string, answerKey: string | null][], rows: [string, number][]][];

let chats: Map<string, PlacementMemory> | null = null;
let lastStored: string | undefined;

/** One chat's first placements. Every new placement is saved for the next reload. */
export class PlacementMemory extends Map<string, FirstPlacement> {
  readonly drawn: DrawnRows = { positions: new Map(), first: 0, next: 0, remember: () => save() };

  override set(key: string, placement: FirstPlacement): this {
    const known = super.get(key);
    if (known !== undefined && sameFirstPlacement(known, placement)) return this;
    super.delete(key);
    super.set(key, placement);
    while (this.size > PLACEMENT_LIMIT) super.delete(this.keys().next().value!);
    if (loading === 0) save();
    return this;
  }
}

let loading = 0;

function sameFirstPlacement(left: FirstPlacement, right: FirstPlacement): boolean {
  return left.kind === right.kind && (left.kind === "row" || left.answerKey === (right as { answerKey: string }).answerKey);
}

function storage(): Storage | undefined {
  try {
    return typeof window === "undefined" ? undefined : window.localStorage;
  } catch {
    return undefined;
  }
}

function load(): Map<string, PlacementMemory> {
  if (chats !== null) return chats;
  chats = new Map();
  loading += 1;
  try {
    const parsed: unknown = JSON.parse(storage()?.getItem(STORAGE_KEY) ?? "[]");
    if (Array.isArray(parsed)) for (const chat of parsed.slice(-CHAT_LIMIT)) {
      if (!Array.isArray(chat) || typeof chat[0] !== "string" || !Array.isArray(chat[1])) continue;
      const memory = new PlacementMemory();
      for (const entry of chat[1].slice(-PLACEMENT_LIMIT)) {
        if (!Array.isArray(entry) || typeof entry[0] !== "string") continue;
        if (typeof entry[1] === "string") memory.set(entry[0], { kind: "inline", answerKey: entry[1] });
        else if (entry[1] === null) memory.set(entry[0], { kind: "row" });
      }
      if (Array.isArray(chat[2])) for (const entry of chat[2].slice(-ROW_ALIAS_LIMIT)) {
        if (!Array.isArray(entry) || typeof entry[0] !== "string" || typeof entry[1] !== "number" || !Number.isFinite(entry[1])) continue;
        memory.drawn.positions.set(entry[0], entry[1]);
        memory.drawn.first = Math.min(memory.drawn.first, Math.floor(entry[1]));
        memory.drawn.next = Math.max(memory.drawn.next, Math.floor(entry[1]) + 1);
      }
      chats.set(chat[0], memory);
    }
  } catch {
    // A placement record only keeps a message still, so unreadable storage is harmless.
  } finally {
    loading -= 1;
  }
  return chats;
}

function save(): void {
  const store = storage();
  if (store === undefined || chats === null) return;
  const stored: Stored = [...chats].map(([chatKey, memory]) => [chatKey,
    [...memory].map(([rowKey, placement]) => [rowKey, placement.kind === "inline" ? placement.answerKey : null]),
    [...memory.drawn.positions].slice(-ROW_ALIAS_LIMIT)]);
  try {
    const encoded = JSON.stringify(stored);
    if (encoded === lastStored) return;
    store.setItem(STORAGE_KEY, encoded);
    lastStored = encoded;
  } catch {
    // A placement record only keeps a message still, so unavailable storage is harmless.
  }
}

/** First placements for one chat, kept across remounts and reloads in this browser. */
export function chatPlacementMemory(chatKey: string): PlacementMemory {
  const known = load();
  let memory = known.get(chatKey);
  if (memory === undefined) memory = new PlacementMemory();
  else known.delete(chatKey);
  // The most recently opened chats are kept.
  known.set(chatKey, memory);
  while (known.size > CHAT_LIMIT) known.delete(known.keys().next().value!);
  return memory;
}

/** Forgets the loaded copy, so the next read comes from storage. For tests. */
export function resetPlacementMemoryForTests(): void {
  chats = null;
  lastStored = undefined;
}
