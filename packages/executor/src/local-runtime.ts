/** Development only: run connector code in a local workerd process instead of the Cloudflare runner. */
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect } from "effect";
import { workerdApps } from "@executor-js/sdk/node";
import type { ConnectorRuntime } from "./tenant.ts";

export const localWorkerdRuntime = (directory: string): ConnectorRuntime => ({ orgId, blobs, executor }) =>
  workerdApps({ directory: `${directory}/${encodeURIComponent(orgId)}`, blobs, executor }).pipe(
    Effect.provide(NodeServices.layer),
  );
