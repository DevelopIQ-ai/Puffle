"use client"

import { useEffect, useRef, useState } from "react"

/**
 * Follows `active` calmly: it turns on only once `active` has lasted `delay`
 * ms, and once on it stays on for at least `minimum` ms. A quick task then
 * never flashes a loading state, and a slow one never blinks one away.
 */
export function useCalmFlag(active: boolean, { delay = 0, minimum = 0 }: { delay?: number; minimum?: number } = {}): boolean {
  const [shown, setShown] = useState(active && delay === 0)
  const since = useRef(shown ? Date.now() : 0)
  useEffect(() => {
    if (active === shown) return
    const wait = active ? delay : Math.max(0, minimum - (Date.now() - since.current))
    const timer = window.setTimeout(() => {
      since.current = Date.now()
      setShown(active)
    }, wait)
    return () => window.clearTimeout(timer)
  }, [active, shown, delay, minimum])
  return shown
}
