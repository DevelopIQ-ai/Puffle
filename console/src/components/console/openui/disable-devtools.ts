/** Stops @openuidev/react-lang loading its devtools script from a CDN. */
(globalThis as Record<symbol, unknown>)[Symbol.for("openui.devtools.autoMount")] = true;

export {};
