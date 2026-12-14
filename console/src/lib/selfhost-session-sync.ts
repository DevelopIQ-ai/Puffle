const SESSION_CHANGE_KEY = "puffle.selfhost-session-change";

/** Only invalidation crosses tabs, never identity, credentials or bearer tokens. */
export function publishSelfhostSessionChange(): void {
  try {
    window.localStorage.setItem(SESSION_CHANGE_KEY, `${Date.now()}:${Math.random()}`);
  } catch {
    // Storage-disabled tabs still revalidate when they regain focus.
  }
}

export function subscribeSelfhostSessionChanges(refresh: () => void): () => void {
  const onStorage = (event: StorageEvent) => {
    try {
      if (event.key === SESSION_CHANGE_KEY && event.newValue && event.storageArea === window.localStorage) refresh();
    } catch { /* Storage access can be disabled independently in each tab. */ }
  };
  window.addEventListener("storage", onStorage);
  return () => window.removeEventListener("storage", onStorage);
}
