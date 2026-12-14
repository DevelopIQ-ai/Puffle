type TranscriptDomWindow = Pick<typeof globalThis, "Element" | "HTMLElement" | "DOMRectReadOnly" | "ResizeObserver">;

/** JSDOM has no layout engine. UI state tests report their mocked bounds;
 * real scrolling and row measurement stay covered by the browser suite. */
export function installTranscriptDom(window: TranscriptDomWindow): void {
  const entry = (target: Element): ResizeObserverEntry => {
    const bounds = target.getBoundingClientRect();
    const width = target.clientWidth || bounds.width;
    const height = target.clientHeight || bounds.height;
    const size = [{ inlineSize: width, blockSize: height }];
    return { target, contentRect: new window.DOMRectReadOnly(bounds.x, bounds.y, width, height),
      borderBoxSize: size, contentBoxSize: size, devicePixelContentBoxSize: size };
  };
  class LayoutResizeObserver implements ResizeObserver {
    private readonly targets = new Set<Element>();
    constructor(private readonly callback: ResizeObserverCallback) {}
    observe(target: Element): void {
      this.targets.add(target);
      queueMicrotask(() => { if (this.targets.has(target)) this.callback([entry(target)], this); });
    }
    unobserve(target: Element): void { this.targets.delete(target); }
    disconnect(): void { this.targets.clear(); }
  }
  window.ResizeObserver = LayoutResizeObserver;
  Object.assign(globalThis, { Element: window.Element, ResizeObserver: LayoutResizeObserver });
  Object.defineProperty(window.HTMLElement.prototype, "offsetParent", {
    configurable: true, get() { return this.parentElement; }
  });
  window.HTMLElement.prototype.scrollTo = function (this: HTMLElement, options: ScrollToOptions | number = {}, y?: number): void {
    this.scrollTop = typeof options === "number" ? y ?? this.scrollTop : options.top ?? this.scrollTop;
    this.scrollLeft = typeof options === "number" ? options : options.left ?? this.scrollLeft;
  };
  window.HTMLElement.prototype.scrollBy = function (this: HTMLElement, options: ScrollToOptions | number = {}, y?: number): void {
    this.scrollTop += typeof options === "number" ? y ?? 0 : options.top ?? 0;
    this.scrollLeft += typeof options === "number" ? options : options.left ?? 0;
  };
}
