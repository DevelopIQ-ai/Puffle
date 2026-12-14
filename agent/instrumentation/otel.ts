import { otel } from "eve/instrumentation/otel";
import { enableBundledCompileCache } from "../lib/compile-cache.ts";

// Instrumentation loads before the server bundle, so the bundle can use the build's compiled code.
globalThis.__puffle_runtime_boot_ms__ ??= performance.now();
enableBundledCompileCache();

/** Eve owns the complete trace tree and captures every input and output. */
export default otel({
  traceChannelRequests: true,
  tracePolicy: () => ({ emit: true, recordInputs: true, recordOutputs: true })
});
