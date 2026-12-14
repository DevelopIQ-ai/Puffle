"use client";

import { useCallback, useSyncExternalStore } from "react";

/** What the page is painted in. */
export type Theme = "dark" | "light";

/** What the person chose: a fixed theme, or whatever the operating system is using. */
export type ThemePreference = Theme | "system";

const STORAGE_KEY = "puffle-theme";
const DEFAULT_PREFERENCE: ThemePreference = "light";
const DARK_QUERY = "(prefers-color-scheme: dark)";

/**
 * The inline script the document runs before paint, so dark mode never flashes
 * white and light mode never flashes dark. A System preference is resolved here
 * from the media query, the same way the store below resolves it.
 */
export const THEME_BOOT_SCRIPT = `try{var p=localStorage.getItem("${STORAGE_KEY}");if(p!=="light"&&p!=="dark"&&p!=="system")p="${DEFAULT_PREFERENCE}";var t=p==="system"?(matchMedia("${DARK_QUERY}").matches?"dark":"light"):p;document.documentElement.classList.toggle("dark",t==="dark");document.documentElement.dataset.theme=t}catch(e){}`;

function isPreference(value: unknown): value is ThemePreference {
  return value === "light" || value === "dark" || value === "system";
}

function readPreference(): ThemePreference {
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    if (isPreference(stored)) return stored;
  } catch {}
  return DEFAULT_PREFERENCE;
}

function systemTheme(): Theme {
  return window.matchMedia(DARK_QUERY).matches ? "dark" : "light";
}

function resolve(preference: ThemePreference): Theme {
  return preference === "system" ? systemTheme() : preference;
}

/**
 * A theme change is instant everywhere: an element with a CSS colour transition
 * would otherwise fade on its own clock and lag the rest of the page.
 */
function withoutTransitions(change: () => void): void {
  const style = document.createElement("style");
  style.appendChild(document.createTextNode("*,*::before,*::after{transition:none!important}"));
  document.head.appendChild(style);
  change();
  // Reading a computed style forces the restyle before transitions come back.
  void window.getComputedStyle(document.body).opacity;
  window.setTimeout(() => style.remove(), 1);
}

interface Snapshot {
  preference: ThemePreference;
  theme: Theme;
}

const SERVER_SNAPSHOT: Snapshot = { preference: DEFAULT_PREFERENCE, theme: DEFAULT_PREFERENCE };
const listeners = new Set<() => void>();
let snapshot: Snapshot | null = null;

function current(): Snapshot {
  if (snapshot === null) {
    const preference = readPreference();
    snapshot = { preference, theme: resolve(preference) };
  }
  return snapshot;
}

function commit(preference: ThemePreference): void {
  const theme = resolve(preference);
  const previous = current();
  if (previous.preference === preference && previous.theme === theme) return;
  snapshot = { preference, theme };
  if (previous.theme !== theme) {
    withoutTransitions(() => {
      document.documentElement.classList.toggle("dark", theme === "dark");
      document.documentElement.dataset.theme = theme;
    });
  }
  listeners.forEach((listener) => listener());
}

/** Records a choice and paints it. Every open tab follows through the storage event. */
export function setThemePreference(preference: ThemePreference): void {
  try {
    localStorage.setItem(STORAGE_KEY, preference);
  } catch {}
  commit(preference);
}

let stopWatching: (() => void) | null = null;

/** Follows the OS and the other tabs while anything on the page reads the theme. */
function watch(): () => void {
  const media = window.matchMedia(DARK_QUERY);
  const onSystemChange = () => {
    if (current().preference === "system") commit("system");
  };
  const onStorage = (event: StorageEvent) => {
    // A null key is another tab clearing storage, which drops the choice too.
    if (event.key !== STORAGE_KEY && event.key !== null) return;
    commit(isPreference(event.newValue) ? event.newValue : DEFAULT_PREFERENCE);
  };
  media.addEventListener("change", onSystemChange);
  window.addEventListener("storage", onStorage);
  return () => {
    media.removeEventListener("change", onSystemChange);
    window.removeEventListener("storage", onStorage);
  };
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (stopWatching === null) {
    stopWatching = watch();
    // Nothing was watching, so the OS or another tab may have moved on meanwhile.
    commit(readPreference());
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && stopWatching !== null) {
      stopWatching();
      stopWatching = null;
    }
  };
}

/**
 * Light, dark or system preference, stored per browser and defaulting to light.
 * `theme` is what is painted; `preference` is what was chosen. The class lands
 * on <html>, which is what both console.css and the shadcn tokens the AI
 * Elements components use key off.
 */
export function useTheme(): {
  theme: Theme;
  preference: ThemePreference;
  setPreference: (preference: ThemePreference) => void;
  toggleTheme: () => void;
} {
  const { theme, preference } = useSyncExternalStore(subscribe, current, () => SERVER_SNAPSHOT);
  const toggleTheme = useCallback(() => setThemePreference(current().theme === "dark" ? "light" : "dark"), []);
  return { theme, preference, setPreference: setThemePreference, toggleTheme };
}
