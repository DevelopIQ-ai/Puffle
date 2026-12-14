/**
 * A visible text commit followed by a browser paint opportunity. This is an
 * approximation of compositor paint, deliberately separate from stream arrival.
 * Hidden tabs and detached nodes never contribute a sample.
 */
export function observeChatTextPaint(element: HTMLElement, painted: () => void): () => void {
  const document = element.ownerDocument;
  const view = document.defaultView;
  if (!view || document.visibilityState !== "visible" || !view.IntersectionObserver) return () => undefined;
  let frame: number | undefined;
  let visible = false;
  let stopped = false;
  const stop = () => {
    stopped = true;
    if (frame !== undefined) view.cancelAnimationFrame(frame);
    observer.disconnect();
    mutations.disconnect();
    document.removeEventListener("visibilitychange", onHidden);
  };
  const onHidden = () => { if (document.visibilityState !== "visible") stop(); };
  const schedule = () => {
    if (!visible || stopped || frame !== undefined || !element.textContent?.trim()) return;
    frame = view.requestAnimationFrame(() => {
      // rAF runs before rendering. The second frame follows a paint opportunity
      // for the committed node, rather than timing React's render or the event.
      frame = view.requestAnimationFrame(() => {
        frame = undefined;
        if (stopped || !visible || !element.isConnected || document.visibilityState !== "visible"
          || !element.textContent?.trim()) return;
        // The transcript can hide rows while it places them, so wait for the reveal.
        if (element.checkVisibility?.({ checkOpacity: true, checkVisibilityCSS: true }) === false) {
          schedule();
          return;
        }
        stop();
        painted();
      });
    });
  };
  const observer = new view.IntersectionObserver((entries) => {
    visible = entries.some((entry) => entry.target === element && entry.isIntersecting);
    schedule();
  });
  const mutations = new view.MutationObserver(schedule);
  mutations.observe(element, { childList: true, subtree: true, characterData: true });
  document.addEventListener("visibilitychange", onHidden);
  observer.observe(element);
  return stop;
}
