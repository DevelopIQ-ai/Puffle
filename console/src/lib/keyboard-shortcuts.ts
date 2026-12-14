/**
 * Every keyboard shortcut the console answers to, and how each one is spelled
 * on the reader's platform.
 *
 * A shortcut is declared once here, platform neutral: `mod` is Command on a
 * mac and Ctrl everywhere else, so one entry is both the binding and what the
 * UI prints beside the control it triggers. Adding a shortcut is adding an
 * entry, then `useKeyboardShortcut(id, ...)` where it acts and
 * `<ShortcutKeys shortcut={id} />` (or `Hint`'s `shortcut`) where it shows.
 */

export type ShortcutPlatform = "mac" | "other";

type Modifier = "mod" | "alt" | "shift";

export interface KeyboardShortcut {
  /** What the shortcut does, in the words of the control it mirrors. */
  label: string;
  /** The key as printed on the keycap, uppercase for a letter. */
  key: string;
  /** The physical key, used when the layout types no latin character. */
  code: string;
  mod?: boolean;
  alt?: boolean;
  shift?: boolean;
}

export const KEYBOARD_SHORTCUTS = {
  // Not mod+N: browsers keep it for a new window and never hand it to a page.
  // mod+Shift+O is a browser shortcut too (bookmarks) but not a reserved one:
  // the supported browsers, Chrome and Edge (Chromium), Firefox and Safari
  // (WebKit), hand it to the page first and skip their own action once the
  // page cancels it. e2e/shortcuts checks this in all three engines.
  newChat: { label: "New chat", key: "O", code: "KeyO", mod: true, shift: true },
  // mod+K is the address bar's search in Chrome, Edge and Firefox, and none
  // of them reserve it, so a page that cancels it keeps it.
  searchChats: { label: "Search chats", key: "K", code: "KeyK", mod: true }
} as const satisfies Record<string, KeyboardShortcut>;

export type ShortcutId = keyof typeof KEYBOARD_SHORTCUTS;

/** How each platform prints a modifier and names it for `aria-keyshortcuts`. */
const MODIFIER_NAMES: Record<ShortcutPlatform, Record<Modifier, { glyph: string; aria: string }>> = {
  mac: {
    mod: { glyph: "⌘", aria: "Meta" },
    alt: { glyph: "⌥", aria: "Alt" },
    shift: { glyph: "⇧", aria: "Shift" }
  },
  other: {
    mod: { glyph: "Ctrl", aria: "Control" },
    alt: { glyph: "Alt", aria: "Alt" },
    shift: { glyph: "Shift", aria: "Shift" }
  }
};

/** Each platform's own modifier order: Apple's menus put Command last. */
const MODIFIER_ORDER: Record<ShortcutPlatform, readonly Modifier[]> = {
  mac: ["alt", "shift", "mod"],
  other: ["mod", "alt", "shift"]
};

const KEY_SEPARATOR: Record<ShortcutPlatform, string> = { mac: "", other: "+" };

interface PlatformSource {
  platform?: string;
  userAgentData?: { platform?: string };
}

export function shortcutPlatform(source: PlatformSource | undefined): ShortcutPlatform {
  const name = source?.userAgentData?.platform || source?.platform || "";
  return /mac|iphone|ipad|ipod/i.test(name) ? "mac" : "other";
}

function heldModifiers(shortcut: KeyboardShortcut, platform: ShortcutPlatform): Modifier[] {
  return MODIFIER_ORDER[platform].filter((modifier) => shortcut[modifier] === true);
}

/** The keys in the order they are printed, e.g. ⇧ ⌘ O or Ctrl Shift O. */
export function shortcutKeys(shortcut: KeyboardShortcut, platform: ShortcutPlatform): string[] {
  return [...heldModifiers(shortcut, platform).map((modifier) => MODIFIER_NAMES[platform][modifier].glyph), shortcut.key];
}

/** The shortcut as one string: ⇧⌘O on a mac, Ctrl+Shift+O elsewhere. */
export function shortcutText(shortcut: KeyboardShortcut, platform: ShortcutPlatform): string {
  return shortcutKeys(shortcut, platform).join(KEY_SEPARATOR[platform]);
}

/**
 * The value for a control's `aria-keyshortcuts`, e.g. Meta+Shift+O: the
 * platform's own keys, in the attribute's usual order rather than Apple's.
 */
export function shortcutAria(shortcut: KeyboardShortcut, platform: ShortcutPlatform): string {
  return [...heldModifiers(shortcut, "other").map((modifier) => MODIFIER_NAMES[platform][modifier].aria), shortcut.key].join("+");
}

type ShortcutEvent = Pick<KeyboardEvent, "key" | "code" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">;

/**
 * Whether a keydown is this shortcut, with exactly its modifiers held: ⇧⌘O
 * must not also fire on ⌃⇧⌘O. The typed character decides on a latin layout,
 * so a Dvorak reader presses the O they see; a layout that types no latin
 * character falls back to the physical key.
 */
export function matchesShortcut(event: ShortcutEvent, shortcut: KeyboardShortcut, platform: ShortcutPlatform): boolean {
  const modDown = platform === "mac" ? event.metaKey : event.ctrlKey;
  const otherDown = platform === "mac" ? event.ctrlKey : event.metaKey;
  if (otherDown || modDown !== (shortcut.mod === true)) return false;
  if (event.altKey !== (shortcut.alt === true) || event.shiftKey !== (shortcut.shift === true)) return false;
  const latin = /^[\x20-\x7e]$/.test(event.key);
  return latin ? event.key.toUpperCase() === shortcut.key.toUpperCase() : event.code === shortcut.code;
}
