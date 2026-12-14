export function watchAgentHealth(refresh: () => Promise<void>, followActivity = false): () => void {
  const onRefresh = () => {
    if (document.visibilityState === "visible") void refresh().catch(() => undefined);
  };
  const timer = window.setInterval(onRefresh, followActivity ? 1_000 : 10_000);
  window.addEventListener("focus", onRefresh);
  document.addEventListener("visibilitychange", onRefresh);
  return () => {
    window.clearInterval(timer);
    window.removeEventListener("focus", onRefresh);
    document.removeEventListener("visibilitychange", onRefresh);
  };
}
