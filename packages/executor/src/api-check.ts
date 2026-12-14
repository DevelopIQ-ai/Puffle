/**
 * Compile-time check that the implementation still satisfies index.d.ts, the types
 * puffle compiles against. It has no runtime effect and is not exported.
 */
import type * as Declared from "../index.d.ts";
import type { TenantDatabase, TenantExecuteOutcome, TenantExecutor, TenantExecutorOptions, TenantExecutorMigrationFence, TenantExecutorMigrationTrial } from "./tenant.ts";
import type { CloudflareRunnerOptions } from "./cloudflare-runtime.ts";
import type { cloudflareRunnerRuntime } from "./cloudflare-runtime.ts";
import type { PendingToolContext } from "./approvals.ts";
import type { McpExecutionResult } from "@executor-js/mcp";
import type { ElicitationResponse } from "@executor-js/sdk/core";
import type { promiseExecutor } from "../../../vendor/executor/packages/sdk/src/implementation/promise.ts";
import type { ExecutorSdk } from "../index.d.ts";

type Assignable<From, To> = [From] extends [To] ? true : never;

export const apiCheck: [
  Assignable<TenantExecuteOutcome, Declared.ExecuteOutcome>,
  Assignable<Declared.TenantExecutorOptions, Omit<TenantExecutorOptions, "runtime">>,
  Assignable<Declared.TenantDatabase, TenantDatabase>,
  Assignable<Declared.CloudflareRunnerOptions, CloudflareRunnerOptions>,
  Assignable<ReturnType<typeof cloudflareRunnerRuntime>, Declared.ConnectorRuntime>,
  Assignable<Awaited<ReturnType<TenantExecutor["execute"]>>, Declared.ExecuteOutcome>,
  Assignable<Awaited<ReturnType<TenantExecutor["executions"]["execute"]>>, Declared.EmbeddedExecution>,
  Assignable<Declared.EmbeddedResumeResponse, ElicitationResponse>,
  Assignable<PendingToolContext, Declared.PendingToolContext>,
  Assignable<ReturnType<typeof promiseExecutor>, ExecutorSdk>,
  Assignable<Declared.TenantExecutorMigrationFence, TenantExecutorMigrationFence>,
  Assignable<TenantExecutorMigrationTrial["close"], Declared.TenantExecutorMigrationTrial["close"]>,
  Assignable<TenantExecutor["connectionMetadata"], Declared.TenantExecutor["connectionMetadata"]>,
] = [true, true, true, true, true, true, true, true, true, true, true, true, true];

const _executionAssignable: Assignable<McpExecutionResult, Declared.EmbeddedExecution> = true;
export { _executionAssignable };
