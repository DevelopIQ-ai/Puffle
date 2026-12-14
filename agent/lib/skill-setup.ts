import { missingSetupCredentials, type SkillSource } from "./skill-repositories.ts";
import { createHash } from "node:crypto";
import { query } from "@puffle/memory";
import { executorInventory, executorIntegrationTools } from "./executor.ts";
import { memberId, withOrgScope, type OrgScopedContext } from "./org.ts";
import { OrgConfigConflictError, OrgConfigError } from "./org-config.ts";
import type { SkillExecutionInput } from "./skill-run-contract.ts";
import { safeSkillSetupText } from "./skill-run-receipt.ts";

import { skillSetupConfigurationSchema, type SkillSetupConfiguration, type SkillSetupView, type SkillRequirementState } from "./skill-setup-contract.ts";
import { pendingSkillProposal } from "./skill-proposals.ts";
import { skillProviderForms } from "./skill-provider-preparation.ts";
export { skillSetupConfigurationSchema } from "./skill-setup-contract.ts";
export type { SkillSetupConfiguration, SkillSetupView } from "./skill-setup-contract.ts";

export function validateSkillSetup(value: unknown) {
  const configuration = skillSetupConfigurationSchema.parse(value);
  // Enforced at save time rather than in the schema so a stored contract that
  // predates these rules still parses for reads. An executable setup must
  // name its invocations, and the executable element is always literal: a
  // parameter slot at argv[0] would let a task run choose its own binary.
  if (configuration.execution) {
    if (configuration.execution.hostCapabilities.length && configuration.execution.adapters.length === 0) {
      throw new OrgConfigError("A host-capability grant does not connect the engine. Save a credential-free wrapper in execution.adapters, point the task command at it, call the Puffle SDK for the declared capability and invoke the pinned engine with its documented required flags. Do not claim setup complete from --help or --diagnose.");
    }
    if (configuration.execution.adapters.length && !configuration.execution.commands.some(command =>
      configuration.execution!.adapters.some(adapter => command.argv.includes(adapter.path)))) {
      throw new OrgConfigError("A saved adapter must be invoked by an execution command template. Additional adapter files may be imported by that wrapper.");
    }
    if (configuration.execution.commands.length === 0) {
      throw new OrgConfigError("An executable setup needs every documented invocation in execution.commands.");
    }
    configuration.execution.commands.forEach((command, index) => {
      if (/^<[a-z][a-z0-9_]{0,31}>$/u.test(command.argv[0]!)) {
        throw new OrgConfigError(`execution.commands[${index}].argv[0] names the executable and must be a literal element, never a parameter slot.`);
      }
    });
  }
  const publicText = (value: unknown): boolean => typeof value === "string" ? safeSkillSetupText(value)
    : Array.isArray(value) ? value.every(publicText)
      : value !== null && typeof value === "object" ? Object.values(value).every(publicText) : true;
  if (!publicText(configuration)) throw new OrgConfigError("Remove credentials from setup metadata. Use secure connection forms.");
  return { ...configuration, contractVersion: 1 as const };
}

export async function saveSkillSetup(orgId: string, name: string, expectedRevision: number, value: unknown) {
  const encoded = JSON.stringify(validateSkillSetup(value));
  const fingerprint = createHash("sha256").update(encoded).digest("hex");
  // Lock the current skill revision for the statement so an edit cannot race setup publication.
  const rows = await query(`WITH current AS (
    SELECT org_id,slug,revision FROM org_skills WHERE org_id=$1 AND slug=$2 AND revision=$3
      AND enabled=true AND deleted=false FOR UPDATE
  ) INSERT INTO org_skill_setups (org_id,slug,skill_revision,configuration,fingerprint)
    SELECT org_id,slug,revision,$4::jsonb,$5 FROM current
    ON CONFLICT (org_id,slug) DO UPDATE SET skill_revision=EXCLUDED.skill_revision,
      configuration=EXCLUDED.configuration,fingerprint=EXCLUDED.fingerprint,updated_at=now()
    RETURNING fingerprint`, [orgId, name, expectedRevision, encoded, fingerprint]);
  if (!rows.length) throw new OrgConfigConflictError(expectedRevision);
  return { saved: true, name, revision: expectedRevision };
}

export async function skillSetupStatus(ctx: OrgScopedContext, name: string,
  dependencies: { inventory?: typeof executorInventory; catalog?: typeof executorIntegrationTools } = {}): Promise<SkillSetupView> {
  return withOrgScope(ctx, async caller => {
    const rows = await query<{ revision: number; skill_revision: number | null; configuration: SkillSetupConfiguration | null; fingerprint: string | null; enabled: boolean; executable: boolean; source: SkillSource | null }>(
      `SELECT skill.revision,skill.enabled,setup.skill_revision,setup.configuration,setup.fingerprint,
        (SELECT src.source FROM org_skill_sources src WHERE src.org_id=skill.org_id AND src.slug=skill.slug AND src.skill_revision=skill.revision) AS source,
        EXISTS (SELECT 1 FROM org_skill_sources src WHERE src.org_id=skill.org_id AND src.slug=skill.slug AND src.skill_revision=skill.revision AND src.source->>'kind'='github') AS executable
       FROM org_skills skill LEFT JOIN org_skill_setups setup ON setup.org_id=skill.org_id AND setup.slug=skill.slug
       WHERE skill.org_id=$1 AND skill.slug=$2 AND skill.deleted=false`, [caller.orgId, name]);
    const row = rows[0];
    const proposal = await pendingSkillProposal(caller.orgId, name);
    const review = { name, ...(row ? { revision: row.revision } : {}), ...(proposal ? { proposal } : {}), ...(row?.source ? { source: row.source } : {}) };
    if (!row?.configuration) return { ...review, status: "unchecked", requirements: [] };
    if (!row.enabled || row.revision !== row.skill_revision) return { ...review, status: "stale", requirements: [] };
    const configuration = skillSetupConfigurationSchema.parse(row.configuration);
    if (configuration.runtime === "unsupported" || (configuration.runtime !== "instructions" && !row.executable)) {
      return { ...review, status: "unsupported", configuration, requirements: [] };
    }
    if (configuration.runtime !== "instructions"
      && (!Object.hasOwn(row.configuration, "workflow") || !Object.hasOwn(row.configuration, "execution"))) {
      return { ...review, status: "needs_review", configuration, requirements: [] };
    }
    const missingCredentials = row.source?.kind === "github"
      ? row.source.setupDocumentsComplete === false ? null : row.source.setupCredentials ? missingSetupCredentials(configuration, row.source.setupCredentials) : null : [];
    const inventory = configuration.requirements.length ? await (dependencies.inventory ?? executorInventory)(ctx).catch(() => null) : null;
    const forms = await skillProviderForms(caller.orgId, name, row.revision);
    const requirements = await Promise.all(configuration.requirements.map(async item => {
      const form = forms.get(item.integration);
      // A documented API-key provider answers its own connection state: the
      // stored sealed key is the connection, and no executor account or
      // operation catalog is involved. The key only connects what the
      // verified form covers, so a form that lost readiness reports
      // needs_connection again instead of passing on the key alone.
      if (form?.kind === "key") {
        const operations = form.operations ?? [];
        const allowed = form.operations?.filter(op => op.allowed) ?? [];
        const state: SkillRequirementState = !operations.length || !item.tools.every(name => operations.some(op => op.name === name)) ? "needs_operation"
          : form.status !== "ready" || !form.credential ? "needs_connection"
          : !allowed.length || !item.tools.every(name => allowed.some(op => op.name === name)) ? "needs_operation" : "connected";
        return { ...item, state, form };
      }
      let state: SkillRequirementState = "unknown";
      if (inventory?.status === "ready") {
        const integration = inventory.integrations.find(entry => entry.slug === item.integration);
        const accounts = integration?.connections.filter(account => account.invocationEnabled !== false) ?? [];
        state = !integration ? "needs_connector" : !accounts.length ? "needs_connection" : "connected";
        if (state === "connected" && !item.tools.length) state = "needs_operation";
        if (state === "connected" && item.tools.length) {
          // A saved credential does not prove the read operations this skill needs exist.
          const catalog = await (dependencies.catalog ?? executorIntegrationTools)(ctx, item.integration).catch(() => null);
          if (catalog?.status !== "ready") state = "unknown";
          else if (!item.tools.every(name => catalog.tools.some(tool => tool.name === name && tool.readOnly === true && tool.destructive !== true
            && accounts.some(account => {
              const metadata = tool.accounts?.find(entry => entry.owner === account.owner && entry.connection === account.name);
              return (!tool.accounts || metadata !== undefined) && metadata?.readOnly !== false && metadata?.destructive !== true
                && !tool.permissions?.some(permission => permission.owner === account.owner && permission.connection === account.name && permission.action !== "approve");
            })))) state = "needs_operation";
        }
      } else if (inventory?.status === "not_configured") state = "needs_connector";
      return { ...item, state, ...(form ? { form } : {}) };
    }));
    // Revalidate persisted checks too: older releases recorded successful help
    // probes, which cannot establish readiness for an executable task.
    const checks = await query<{ verified_at: Date }>(`SELECT checks.verified_at FROM org_skill_setup_checks checks
      JOIN org_skill_runs receipt ON receipt.org_id=checks.org_id AND receipt.slug=checks.slug
        AND receipt.member_id=checks.member_id AND receipt.skill_revision=checks.skill_revision AND receipt.run_key=checks.run_key
        AND receipt.state='completed' AND receipt.request->'execution'->>'purpose'='task'
        AND receipt.result->>'ok'='true' AND receipt.result->>'executionGated'='true' AND receipt.result->>'brokerFailures'='0'
      WHERE checks.org_id=$1 AND checks.slug=$2 AND checks.member_id=$3 AND checks.skill_revision=$4 AND checks.setup_fingerprint=$5`,
      [caller.orgId, name, memberId(caller), row.revision, row.fingerprint]);
    const verifiedAt = checks[0]?.verified_at.toISOString();
    const connected = requirements.filter(item => item.required).every(item => item.state === "connected");
    // Only required providers gate readiness: an optional provider whose form
    // is still preparing, failed or unsupported never blocks keyless runs.
    const unpreparedForms = requirements.some(item => item.required && (item.state === "needs_connector" || item.state === "unknown"));
    const optionalMissing = requirements.some(item => !item.required && item.state !== "connected");
    return { ...review, ...(missingCredentials?.length ? { missingCredentials } : {}), status: missingCredentials === null || missingCredentials.length ? "needs_review" : unpreparedForms || !connected ? "needs_setup" : configuration.runtime === "instructions" || verifiedAt ? optionalMissing ? "ready_limited" : "ready" : "connections_ready",
      configuration, requirements, ...(verifiedAt ? { verifiedAt } : {}) };
  });
}

/** Runtime evidence is written only by successful execution, never by a model's claim. */
export async function recordSkillSetupCheck(orgId: string, member: string, revision: number, runKey: string, input: SkillExecutionInput, fingerprint: string | null) {
  if (!fingerprint || input.purpose !== "task") return;
  await query(`INSERT INTO org_skill_setup_checks (org_id,slug,member_id,skill_revision,setup_fingerprint,run_key)
    SELECT setup.org_id,setup.slug,$3,setup.skill_revision,setup.fingerprint,$5 FROM org_skill_setups setup
    JOIN org_skills skill ON skill.org_id=setup.org_id AND skill.slug=setup.slug AND skill.revision=setup.skill_revision AND skill.enabled=true AND skill.deleted=false
    JOIN org_skill_runs receipt ON receipt.org_id=setup.org_id AND receipt.slug=setup.slug AND receipt.run_key=$5
      AND receipt.member_id=$3 AND receipt.skill_revision=setup.skill_revision AND receipt.state='completed'
      AND receipt.request->'execution'->>'purpose'='task'
      AND receipt.result->>'ok'='true' AND receipt.result->>'executionGated'='true' AND receipt.result->>'brokerFailures'='0'
    WHERE setup.org_id=$1 AND setup.slug=$2 AND setup.skill_revision=$4 AND setup.fingerprint=$6
      AND setup.configuration->>'runtime'=$7
      AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements_text(COALESCE(setup.configuration->'execution'->'hostCapabilities','[]'::jsonb)) capability(name)
        WHERE NOT EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(receipt.result->'brokerRequests','[]'::jsonb)) broker(evidence)
          WHERE broker.evidence->>'kind'=capability.name AND (broker.evidence->>'status')::integer BETWEEN 200 AND 299))
      AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(setup.configuration->'requirements') requirement
        WHERE (requirement->>'required')::boolean=true AND
          NOT EXISTS (SELECT 1 FROM org_skill_providers provider
            WHERE provider.org_id=setup.org_id AND provider.slug=setup.slug AND provider.skill_revision=setup.skill_revision
              AND provider.integration=requirement->>'integration' AND provider.state='ready' AND provider.credential IS NOT NULL
              AND jsonb_array_length(provider.operation_grants)>0
              AND EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(receipt.result->'verifiedKeyedOperations','[]'::jsonb)) operation
                WHERE operation->>'integration'=provider.integration AND provider.operation_grants ? (operation->>'name'))
              AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements_text(requirement->'tools') needed(tool)
                WHERE NOT provider.operation_grants ? needed.tool
                  OR NOT EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(receipt.result->'verifiedKeyedOperations','[]'::jsonb)) operation
                    WHERE operation->>'integration'=provider.integration AND operation->>'name'=needed.tool)))
          AND (jsonb_array_length(requirement->'tools')=0 OR EXISTS
            (SELECT 1 FROM jsonb_array_elements_text(requirement->'tools') needed(tool) WHERE NOT EXISTS
              (SELECT 1 FROM jsonb_array_elements($8::jsonb) binding
               WHERE split_part(binding->>'connection','.',1)=requirement->>'integration' AND binding->>'tool'=needed.tool))))
    ON CONFLICT (org_id,slug,member_id) DO UPDATE SET skill_revision=EXCLUDED.skill_revision,
      setup_fingerprint=EXCLUDED.setup_fingerprint,run_key=EXCLUDED.run_key,verified_at=now()`,
    [orgId, input.name, member, revision, runKey, fingerprint, input.runtime, JSON.stringify(input.bindings)]);
}
