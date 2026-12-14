"use client";

import { useEffect, useRef, useState } from "react";
import { ServerMark } from "./brand-icons";
import { integrationLogoKey, knownIntegrationLogo, loadIntegrationLogo, subscribeIntegrationLogo } from "@/lib/integration-logo-loader";

interface IntegrationLogoProps {
  name: string;
  address?: string | null;
  label?: string;
  showFallback?: boolean;
}

/** Warm logos in the background after page load. */
export function preloadIntegrationLogos(addresses: Iterable<string>): () => void {
  if (typeof window === "undefined" || typeof window.Image !== "function" || window.navigator.webdriver) return () => {};
  const list = [...addresses];
  const timer = window.setTimeout(() => {
    for (const address of list) void loadIntegrationLogo(address, { background: true });
  }, 1500);
  return () => window.clearTimeout(timer);
}

/** A provider's own icon, loaded once visible. */
export function IntegrationLogo({ name, address, label, showFallback = true }: IntegrationLogoProps) {
  const key = integrationLogoKey(address);
  const element = useRef<HTMLImageElement | HTMLSpanElement | null>(null);
  const retry = useRef<(failedSrc?: string) => void>(() => {});
  // Storage is read after mount, so hydration matches.
  const [result, setResult] = useState<{ key: string | null; src: string | null | undefined }>(() => ({ key, src: key === null ? null : undefined }));
  const src = result.key === key ? result.src : key === null ? null : undefined;

  useEffect(() => {
    let live = true;
    const unsubscribe = subscribeIntegrationLogo(key, () => {
      if (live) setResult({ key, src: knownIntegrationLogo(key) });
    });
    const load = (failedSrc?: string) => {
      setResult({ key, src: undefined });
      void loadIntegrationLogo(key, { retry: true, ...(failedSrc === undefined ? {} : { failedSrc }) })
        .then(src => { if (live) setResult({ key, src }); });
    };
    retry.current = load;
    const known = knownIntegrationLogo(key);
    let observer: IntersectionObserver | undefined;
    if (known !== undefined) setResult({ key, src: known });
    else if (element.current !== null && typeof IntersectionObserver !== "undefined") {
      observer = new IntersectionObserver(entries => {
        if (!entries.some(entry => entry.isIntersecting)) return;
        observer?.disconnect();
        load();
      }, { rootMargin: "200px" });
      observer.observe(element.current);
    } else load();
    // Retry misses when back online, joining any in-flight retry.
    const online = () => {
      const known = knownIntegrationLogo(key);
      if (known === null || known === undefined) load();
    };
    window.addEventListener("online", online);
    return () => {
      live = false;
      unsubscribe();
      retry.current = () => {};
      observer?.disconnect();
      window.removeEventListener("online", online);
    };
  }, [key]);

  const skeleton = <span ref={node => { element.current = node; }} aria-hidden className={`mark-logo inline-block size-7 shrink-0 rounded-md bg-muted${src === undefined ? " animate-pulse" : ""}`} />;
  if (src === null) return showFallback ? <ServerMark label={label} name={name} /> : skeleton;
  if (src === undefined) return skeleton;
  return <img
    ref={node => { element.current = node; }}
    alt=""
    aria-hidden
    className="mark-logo"
    decoding="async"
    loading="lazy"
    referrerPolicy="no-referrer"
    src={src}
    onError={() => retry.current(src)}
  />;
}
