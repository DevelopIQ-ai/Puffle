import { createHash } from "node:crypto";
import { query } from "@puffle/memory";
import type { ConnectionRecoveryScope } from "./connection-recovery-store.ts";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
export function documentationEndpointHash(value: string): string | null {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.hash) return null;
    return hash(url.href.replace(/\/$/u, ""));
  } catch { return null; }
}

/** An API base can be established by a documented operation beneath it.
 * Match URL boundaries, never a substring in another host or sibling path. */
export function documentationPublishesEndpoint(content: string, endpoint: string, apiBase: boolean): boolean {
  let target: URL;
  try { target = new URL(endpoint); } catch { return false; }
  return [...content.matchAll(/https:\/\/[^\s<>"'`\\)\]]+/gu)].some(match => {
    try {
      const candidate = new URL(match[0].replace(/[.,;]+$/u, ""));
      if (candidate.username || candidate.password || candidate.origin !== target.origin) return false;
      const base = target.pathname.replace(/\/$/u, "");
      const path = candidate.pathname.replace(/\/$/u, "");
      return (candidate.search === target.search || apiBase && !target.search)
        && (path === base || apiBase && !target.search && path.startsWith(`${base}/`));
    } catch { return false; }
  });
}

export async function rememberVerifiedConnectionEndpoint(scope: ConnectionRecoveryScope, endpoint: string,
  proof: { sourceHash: string; evidenceHash: string }, generation: number): Promise<void> {
  const endpointHash = documentationEndpointHash(endpoint);
  if (!endpointHash) return;
  await query(`INSERT INTO executor_connection_documentation (org_id,member_id,session_id,endpoint_hash,source_hash,content_hash)
    SELECT $1,$2,$3,$4,$5,$6 WHERE EXISTS (SELECT 1 FROM executor_connection_recovery
      WHERE org_id=$1 AND member_id=$2 AND session_id=$3 AND generation=$7 AND active=TRUE)
    ON CONFLICT (org_id,member_id,session_id,endpoint_hash) DO UPDATE SET
      source_hash=EXCLUDED.source_hash,content_hash=EXCLUDED.content_hash,observed_at=now()`,
    [scope.orgId,scope.memberId,scope.sessionId,endpointHash,proof.sourceHash,proof.evidenceHash,generation]);
}

/** Only a validated route for this active task can authorize registration.
 * Legacy link observations cannot match the route's validated evidence hash.
 * Callers may select a service only after verifiedSkillProviderScope succeeds:
 * one installation prepares multiple provider forms without starting sign-in.
 * Endpoint, auth, identity, generation and evidence checks remain identical.
 *
 * A declared skill provider may reuse documentation verified anywhere in the
 * same organization: the install conversation, a resumable preparation run and
 * the console are separate sessions writing for one tenant. The service,
 * route, endpoint, authentication, active-recovery, evidence-hash and recency
 * checks are unchanged; only the member/session binding is lifted. */
export async function connectionDocumentationProof(scope: ConnectionRecoveryScope, endpoint: string,
  route: "mcp" | "api", authentication?: "api_key", skillProviderService?: string): Promise<string | null> {
  const endpointHash = documentationEndpointHash(endpoint);
  if (!endpointHash) return null;
  const routeEndpointHash = hash(`${route}\0${new URL(endpoint).href.replace(/\/$/u, "")}`);
  const orgShared = skillProviderService !== undefined;
  const [row] = await query<{ source_hash: string; content_hash: string }>(`SELECT doc.source_hash,doc.content_hash
    FROM executor_connection_documentation doc
    JOIN executor_connection_routes route ON route.org_id=doc.org_id AND route.member_id=doc.member_id
      AND route.session_id=doc.session_id AND route.source_hash=doc.source_hash AND route.evidence_hash=doc.content_hash
    JOIN executor_connection_recovery recovery ON recovery.org_id=route.org_id AND recovery.member_id=route.member_id
      AND recovery.session_id=route.session_id AND recovery.generation=route.generation
    WHERE doc.org_id=$1 AND doc.endpoint_hash=$4
      AND ($9::boolean OR (doc.member_id=$2 AND doc.session_id=$3))
      AND recovery.active=TRUE AND route.service=COALESCE($8::text,recovery.task_service) AND route.route=$5 AND route.endpoint_hash=$6
      AND ($7::text IS NULL OR route.authentication=$7)
      AND route.status IN ('available','setup_required') AND route.checked_at > now()-interval '1 day'
      AND doc.observed_at > now()-interval '1 day'`,
    [scope.orgId, scope.memberId, scope.sessionId, endpointHash, route, routeEndpointHash, authentication ?? null, skillProviderService ?? null, orgShared]);
  return row ? `${row.source_hash}:${row.content_hash}` : null;
}
