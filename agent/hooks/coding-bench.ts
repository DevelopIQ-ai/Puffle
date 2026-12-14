import { defineHook } from "eve/hooks";
import { codingBenchActionsAllowed, codingBenchManifest, codingBenchProfile, codingBenchSnapshotCheck, type CodingBenchProfile } from "../lib/coding-bench.ts";

export function createCodingBenchHook(profile = codingBenchProfile,
  manifestFor: (profile: CodingBenchProfile) => ReturnType<typeof codingBenchManifest> = codingBenchManifest) {
  return defineHook({ events: {
  "turn.started": async (_event, ctx) => {
    if (profile === undefined) return;
    try {
      if (ctx.session.auth.current?.authenticator !== "puffle-gateway") throw new Error("Benchmark requires gateway auth");
      const manifest = await manifestFor(profile);
      const sandbox = await ctx.getSandbox();
      if (!("setNetworkPolicy" in sandbox) || typeof sandbox.setNetworkPolicy !== "function") {
        throw new Error("Benchmark requires a firewall-capable sandbox");
      }
      await sandbox.setNetworkPolicy("deny-all");
      const check = await sandbox.run({ command: codingBenchSnapshotCheck(manifest.tree) });
      if (check.exitCode !== 0) throw new Error("Benchmark snapshot is not pristine");
    } catch {
      console.error("[coding-bench] isolation verification failed; cancelling before the model runs");
      ctx.cancel();
    }
  },
  "call.requested": (event, ctx) => {
    const capability = event.data.capability;
    if (profile !== undefined && !codingBenchActionsAllowed([{
      kind: capability.kind === "tool" ? "tool-call" : capability.kind,
      toolName: capability.name
    }])) {
      console.error("[coding-bench] disallowed capability requested; cancelling before dispatch");
      ctx.cancel();
    }
  }
  } });
}

export default createCodingBenchHook();
