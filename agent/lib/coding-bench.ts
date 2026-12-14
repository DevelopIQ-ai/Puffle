import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { wrapLanguageModel, type LanguageModel } from "ai";
import type { LanguageModelV4CallOptions } from "@ai-sdk/provider";
import type { SandboxSession } from "eve/sandbox";

export const CODING_BENCH_TOOLS = ["bash", "read_file", "write_file", "edit_file", "glob", "grep", "ls", "todo"] as const;
const tools = new Set<string>(CODING_BENCH_TOOLS);

export interface CodingBenchProfile {
  readonly version: 1;
  readonly image: string;
  readonly commit: string;
  readonly model: string;
  readonly network: "deny-all";
  readonly tools: readonly string[];
}

export function readCodingBenchProfile(env: NodeJS.ProcessEnv = process.env): CodingBenchProfile | undefined {
  if (env.PUFFLE_CODING_BENCH === undefined) return undefined;
  if (env.PUFFLE_CODING_BENCH !== "1" || !["development", "test"].includes(env.NODE_ENV ?? "")
    || env.VERCEL !== undefined || env.PUFFLE_MOCK_MODEL === "1") {
    throw new Error("Coding benchmarks require an explicit local development rig with a real model");
  }
  const { PUFFLE_BENCH_IMAGE: image, PUFFLE_BENCH_COMMIT: commit, PUFFLE_BENCH_MODEL: model } = env;
  if (!image || !/^sha256:[a-f0-9]{64}$/u.test(image) || !commit || !/^[a-f0-9]{40}$/u.test(commit)
    || !model || !/^[^\s/]+\/\S+$/u.test(model)) {
    throw new Error("Coding benchmarks require PUFFLE_BENCH_IMAGE (local image ID), PUFFLE_BENCH_COMMIT (full SHA), and PUFFLE_BENCH_MODEL (exact model ID)");
  }
  return { version: 1, image, commit, model, network: "deny-all", tools: CODING_BENCH_TOOLS };
}

// One immutable process profile binds sandbox selection, model calls and preflight.
export const codingBenchProfile = readCodingBenchProfile();

export async function prepareCodingBenchSandbox(sandbox: SandboxSession): Promise<void> {
  const result = await sandbox.run({ command:
    'find /workspace -mindepth 1 -maxdepth 1 ! -name task -exec rm -rf -- {} + && rm -rf "$HOME/.agents/skills"'
  });
  if (result.exitCode !== 0) throw new Error("Unable to remove non-task benchmark resources");
}

export function codingBenchParameters(params: LanguageModelV4CallOptions): LanguageModelV4CallOptions {
  return {
    ...params,
    providerOptions: params.providerOptions === undefined ? undefined : Object.fromEntries(
      Object.entries(params.providerOptions).map(([provider, options]) => {
        const localOptions = { ...options };
        delete localOptions.plugins;
        return [provider, localOptions];
      })
    ),
    tools: params.tools?.filter(tool => tool.type === "function" && tools.has(tool.name)),
    toolChoice: params.toolChoice?.type === "none" ? params.toolChoice : { type: "auto" }
  };
}

export function codingBenchModel(model: LanguageModel, profile = codingBenchProfile): LanguageModel {
  if (profile === undefined) return model;
  if (typeof model === "string") throw new Error("Coding benchmarks require a concrete model");
  // Eve's step.started event uses provider/model, not the SDK's bare modelId.
  const id = `${model.provider.split(".")[0]}/${model.modelId.replace(/^(claude-[a-z]+-\d+)-(\d+)$/u, "$1.$2")}`;
  if (id !== profile.model) {
    throw new Error("Coding benchmark model differs from PUFFLE_BENCH_MODEL; scores must not mix models");
  }
  return wrapLanguageModel({ model, middleware: { specificationVersion: "v4",
    transformParams: async ({ params }) => codingBenchParameters(params) } });
}

export function codingBenchActionsAllowed(actions: readonly { kind: string; toolName?: string }[]): boolean {
  return actions.every(action => action.kind === "tool-call" && tools.has(action.toolName ?? ""));
}

type Inspect = (image: string) => Promise<{ Id: string; Config: { Labels?: Record<string, string> } }>;

const exec = promisify(execFile);
const inspectImage: Inspect = async image => {
  const { stdout } = await exec("docker", ["image", "inspect", image], { timeout: 15_000, maxBuffer: 1024 * 1024 });
  return JSON.parse(stdout)[0];
};

export async function codingBenchManifest(profile: CodingBenchProfile, inspect: Inspect = inspectImage) {
  const image = await inspect(profile.image);
  const labels = image.Config.Labels;
  const tree = labels?.["puffle.bench.tree"];
  if (image.Id !== profile.image || labels?.["puffle.bench.version"] !== "1"
    || labels["puffle.bench.commit"] !== profile.commit || !tree || !/^[a-f0-9]{40}$/u.test(tree)) {
    throw new Error("Coding benchmark image provenance does not match the pinned task");
  }
  return { ...profile, tree };
}

export async function codingBenchIsolationResponse(request: Request, authenticated: boolean,
  profile = codingBenchProfile, inspect: Inspect = inspectImage): Promise<Response> {
  const headers = { "cache-control": "no-store" };
  if (profile === undefined) return new Response(null, { status: 404, headers });
  if (!authenticated) return new Response(null, { status: 401, headers });
  if (request.method !== "GET") return new Response(null, { status: 405, headers });
  try {
    return Response.json(await codingBenchManifest(profile, inspect), { headers });
  } catch {
    return Response.json({ error: "benchmark_image_unverified" }, { status: 503, headers });
  }
}

export function codingBenchSnapshotCheck(tree: string): string {
  if (!/^[a-f0-9]{40}$/u.test(tree)) throw new Error("Invalid benchmark tree");
  return `test "$(git -C /workspace/task rev-list --all --count)" = 1 && `
    + `test -z "$(git -C /workspace/task remote)" && `
    + `objects=$(git -C /workspace/task fsck --no-reflogs --unreachable) && test -z "$objects" && `
    + `test "$(git -C /workspace/task rev-parse HEAD^{tree})" = ${tree} && `
    + "git -C /workspace/task diff --quiet HEAD && test -z \"$(git -C /workspace/task ls-files --others)\"";
}
