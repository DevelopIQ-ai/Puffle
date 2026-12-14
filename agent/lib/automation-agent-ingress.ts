import { AutomationAdmissionFrozenError } from "@puffle/memory";
import { z } from "zod";
import { readWebhookBody } from "./webhook-body.ts";
import { enqueueAutomationAgentMention, type AutomationAgentMentionInput, type AutomationAgentMentionResult } from "./automation-agent-mentions.ts";

const invocation = z.object({
  conversation: z.object({ type: z.string().min(1).max(80), version: z.number().int().positive(), config: z.record(z.string(), z.unknown()) }).strict(),
  message: z.string().min(1).max(16_000),
  deliveryId: z.string().min(1).max(255),
  speakerId: z.string().min(1).max(255)
}).strict();

export interface AutomationAgentIngressDependencies {
  authenticate(request: Request): Promise<string | null>;
  enqueue?(input: AutomationAgentMentionInput): Promise<AutomationAgentMentionResult>;
  /** Called once an occurrence is queued, so its run can start now instead of on the minute tick. */
  queued?(orgId: string, runId: string): void;
}

export async function handleAutomationAgentIngress(request: Request, dependencies: AutomationAgentIngressDependencies): Promise<Response> {
  const orgId = await dependencies.authenticate(request);
  if (!orgId) return Response.json({ ok: false }, { status: 401 });
  const body = await readWebhookBody(request, 32_768);
  if (!body.ok) return Response.json({ ok: false }, { status: 400 });
  let parsed: z.infer<typeof invocation>;
  try { parsed = invocation.parse(JSON.parse(body.rawBody.toString("utf8"))); }
  catch { return Response.json({ ok: false }, { status: 400 }); }
  try {
    const result = await (dependencies.enqueue ?? enqueueAutomationAgentMention)({ orgId, ...parsed });
    if (result.kind === "queued") dependencies.queued?.(orgId, result.runId);
    return Response.json(result, { status: result.kind === "queued" ? 202 : result.kind === "ambiguous" ? 409 : 404 });
  } catch (cause) {
    if (cause instanceof AutomationAdmissionFrozenError) return Response.json({ ok: false }, { status: 503, headers: { "retry-after": "60" } });
    throw cause;
  }
}
