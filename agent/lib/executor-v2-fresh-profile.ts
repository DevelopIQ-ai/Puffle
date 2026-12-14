/** Reviewed post-migration profile provenance. No missing legacy mapping implies freshness. */
import {isDeepStrictEqual} from "node:util";
import {query,executorBackend} from "@puffle/memory";
import {memberId,type OrgCaller} from "./org.ts";
import {migratedPolicyProgramDigest,validateMigratedPolicyProgram,type MigratedPolicyProgram,type FreshMigratedPolicyProfile} from "./executor-migrated-policy.ts";
const refuse=():never=>{throw new Error("Fresh Executor profile provenance could not be verified.");};
const object=(v:unknown):Record<string,unknown>=>{if(v===null||typeof v!=="object"||Array.isArray(v))return refuse();return v as Record<string,unknown>;};
interface CreationInput {app:string;owner:string;subject:string;name?:string;accounts:unknown;idempotencyKey:string;webhookConfig?:unknown;}
export interface FreshProfileCreation {orgId:string;migrationId:string;programDigest:string;app:string;subject:string;idempotencyKey:string;connector:string;}
/** Called before SDK creation by a verified v2 route, never by an operator import.
 * A durable prior profile cannot be claimed, even when its source mapping is missing.
 * Claims survive response-loss retries; completion proves actual native creation. */
export async function claimFreshMigrationProfile(caller:OrgCaller,connector:string,input:CreationInput):Promise<FreshProfileCreation|null>{
  const rows=await query<{program:unknown}>("SELECT program FROM puffle_executor_migrated_policies WHERE org_id=$1",[caller.orgId]);
  if(!rows.length)return null;const p=validateMigratedPolicyProgram(rows[0]!.program);
  if(p.orgId!==caller.orgId||await executorBackend(caller.orgId)!=="v2"||input.owner!=="puffle"||!input.name||input.subject!=="org"&&(input.subject!==memberId(caller)||caller.principalType!=="user"))return refuse();
  if(p.accounts.some(a=>a.connector===connector&&a.targetName===input.name&&(a.scope==="org"?input.subject==="org":a.member===input.subject)))return null;
  const programDigest=migratedPolicyProgramDigest(p),request={name:input.name,accounts:input.accounts,webhookConfig:input.webhookConfig??{}};
  // Insert-before-create proves provenance. ON CONFLICT permits only the same
  // trusted creation claim to finish after a lost response, never a legacy row.
  await query(`INSERT INTO puffle_executor_fresh_profiles(org_id,migration_id,program_digest,app_id,subject,idempotency_key,request,created_by,connector)
    SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9 WHERE NOT EXISTS
      (SELECT 1 FROM executor_installations WHERE app=$4 AND subject=$5 AND idempotency_key=$6)
    ON CONFLICT(org_id,migration_id,app_id,subject,idempotency_key) DO NOTHING`,[p.orgId,p.migrationId,programDigest,input.app,input.subject,input.idempotencyKey,request,caller.principalId,connector]);
  const receipt=(await query<{program_digest:string;request:unknown;connector:string}>("SELECT program_digest,request,connector FROM puffle_executor_fresh_profiles WHERE org_id=$1 AND migration_id=$2 AND app_id=$3 AND subject=$4 AND idempotency_key=$5",[p.orgId,p.migrationId,input.app,input.subject,input.idempotencyKey]))[0];
  if(!receipt)return null;
  if(receipt.connector!==connector||receipt.program_digest!==programDigest||!isDeepStrictEqual(receipt.request,request))return refuse();
  return {orgId:p.orgId,migrationId:p.migrationId,programDigest,app:input.app,subject:input.subject,idempotencyKey:input.idempotencyKey,connector};
}
export async function completeFreshMigrationProfile(claim:FreshProfileCreation,profileId:string):Promise<void>{
  const rows=await query(`UPDATE puffle_executor_fresh_profiles f SET profile_id=p.id,profile_created_at=p.created_at
    FROM executor_installations p JOIN executor_apps a ON a.id=p.app
    WHERE f.org_id=$1 AND f.migration_id=$2 AND f.program_digest=$3 AND f.app_id=$4 AND f.subject=$5 AND f.idempotency_key=$6
      AND f.connector=$8 AND a.slug=f.connector AND p.id=$7 AND p.app=f.app_id AND p.subject=f.subject AND p.owner='puffle' AND a.owner='puffle'
      AND p.idempotency_key=f.idempotency_key AND p.request=f.request AND p.created_at>=f.created_at
      AND (f.profile_id IS NULL OR f.profile_id=p.id) AND p.id NOT LIKE 'ins_migration_%'
    RETURNING f.profile_id`,[claim.orgId,claim.migrationId,claim.programDigest,claim.app,claim.subject,claim.idempotencyKey,profileId,claim.connector]);
  if(rows.length!==1)return refuse();
}
/** Every decision rechecks the actual profile and selected native account lineage.
 * Imported credentials or a renamed/swapped/reused pre-migration account cannot
 * become fresh merely by binding it to a new profile. No provider calls occur. */
export async function readFreshMigrationProfile(caller:OrgCaller,p:MigratedPolicyProgram,context:{connector:string;profileId?:string|null;profileName?:string|null;scope:"org"|"user"}):Promise<FreshMigratedPolicyProfile|null>{
  if(p.orgId!==caller.orgId||!context.profileId||!context.profileName||await executorBackend(caller.orgId)!=="v2")return null;
  const expectedSubject=context.scope==="org"?"org":memberId(caller),programDigest=migratedPolicyProgramDigest(p);
  const row=(await query<Record<string,unknown>>(`SELECT f.program_digest,f.connector saved_connector,f.request saved_request,f.profile_created_at,f.created_at claim_created_at,
    p.id,p.name,p.app,p.owner,p.subject,p.accounts,p.request,p.created_at,p.idempotency_key,a.slug,a.owner app_owner
    FROM puffle_executor_fresh_profiles f JOIN executor_installations p ON p.id=f.profile_id JOIN executor_apps a ON a.id=p.app
    WHERE f.org_id=$1 AND f.migration_id=$2 AND f.profile_id=$3 AND f.app_id=p.app AND f.subject=p.subject AND f.idempotency_key=p.idempotency_key`,[p.orgId,p.migrationId,context.profileId]))[0];
  if(!row||row.saved_connector!==context.connector||object(row.saved_request).name!==row.name||row.program_digest!==programDigest||row.id!==context.profileId||row.name!==context.profileName||row.subject!==expectedSubject||row.owner!=="puffle"||row.app_owner!=="puffle"||row.slug!==context.connector
    ||!isDeepStrictEqual(row.request,row.saved_request)||!Number.isFinite(new Date(row.created_at as string).getTime())||new Date(row.created_at as string).getTime()!==new Date(row.profile_created_at as string).getTime()
    ||!Number.isFinite(new Date(row.claim_created_at as string).getTime())||new Date(row.created_at as string).getTime()<new Date(row.claim_created_at as string).getTime()||String(row.id).startsWith("ins_migration_"))return null;
  const ids=Object.values(object(row.accounts)).flatMap(selection=>typeof selection==="string"?[selection]:Array.isArray(selection)&&selection.every(id=>typeof id==="string")?selection:refuse());
  if(new Set(ids).size!==ids.length)return null;
  const importsTable=ids.length===0?null:(await query<{native_imports_table:string|null}>("SELECT to_regclass('puffle_executor_native_imports')::text native_imports_table WHERE $1::text IS NOT NULL",[p.orgId]))[0]?.native_imports_table??null;
  for(const id of ids){
    const account=(await query<Record<string,unknown>>(importsTable===null
      ?"SELECT id,owner,created_at,false imported FROM executor_accounts WHERE id=$2 AND $1::text IS NOT NULL"
      :`SELECT a.id,a.owner,a.created_at,EXISTS(SELECT 1 FROM puffle_executor_native_imports n WHERE n.org_id=$1 AND n.account_id=a.id) imported
      FROM executor_accounts a WHERE a.id=$2`,[p.orgId,id]))[0];
    if(!account||account.id!==id||account.owner!==(expectedSubject==="org"?"puffle":expectedSubject)||account.imported!==false
      ||!Number.isFinite(new Date(account.created_at as string).getTime())||new Date(account.created_at as string).getTime()<new Date(row.claim_created_at as string).getTime())return null;
  }
  return {profileId:context.profileId,subject:expectedSubject,programDigest};
}
