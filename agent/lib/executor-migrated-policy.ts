import {createHash} from "node:crypto";
/** Retained v1 policy program. This private tenant state is never model context. */
export type MigratedChoice = "allow" | "ask" | "block";
export interface MigratedPolicyProgram {
  version: 1;
  orgId: string;
  migrationId: string;
  sourceBindingId: string;
  sourceSnapshotDigest: string;
  members: { member: string; sourceSubject: string }[];
  accounts: { connector: string; sourceName: string; sourceSubject: string; scope: "org" | "user"; member: string; targetName: string; stagedName?: string; blocked?: {reason: "needs-permission-repair";missingScopes: string[]} }[];
  rules: { id: string; position: string; pattern: string; choice: MigratedChoice; scope: "org" | "user"; sourceSubject: string }[];
  tools: { connector: string; sourceName: string; targetName: string; defaultChoice: MigratedChoice; sourceAccount?: string; sourceSubject?: string; scope?: "org" | "user" }[];
  /** Only reviewed mechanical naming transforms preserve future tool rules. */
  futureToolNames: { connector: string; sourcePrefix: string; targetPrefix: string }[];
}
export class MigratedPolicyError extends Error {
  constructor() { super("Retained Executor policy state is incomplete or changed."); this.name = "MigratedPolicyError"; }
}
const fail = (): never => { throw new MigratedPolicyError(); };
const text = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 512;
const object = (v: unknown): Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : fail();
const fields = (row: Record<string,unknown>, allowed: readonly string[]) => { if (Object.keys(row).some(k => !allowed.includes(k))) fail(); };
export interface FreshMigratedPolicyProfile {profileId:string;subject:string;programDigest:string;}
const canonical=(v:unknown):unknown=>Array.isArray(v)?v.map(canonical):v!==null&&typeof v==="object"?Object.fromEntries(Object.entries(v).sort(([a],[b])=>a<b?-1:a>b?1:0).map(([k,x])=>[k,canonical(x)])):v;
export const migratedPolicyProgramDigest=(p:MigratedPolicyProgram)=>createHash("sha256").update(JSON.stringify(canonical(validateMigratedPolicyProgram(p)))).digest("hex");
const rank: Record<MigratedChoice, number> = { allow: 1, ask: 2, block: 3 };
export function migratedPolicyPatternMatches(pattern: string, address: string): boolean {
  if (!text(pattern) || (pattern.startsWith("*") && pattern !== "*") || pattern.split(".").some(s => !s || s.includes("*") && s !== "*")) fail();
  if (pattern === "*") return true;
  const expected = pattern.split("."), actual = address.split(".");
  for (let i = 0; i < expected.length; i++) {
    if (expected[i] === "*") {
      if (i === expected.length - 1) return actual.length >= i;
      if (i >= actual.length) return false;
    } else if (expected[i] !== actual[i]) return false;
  }
  return expected.length === actual.length;
}
/** Validate every read, including persisted rows that an operator or old build changed. */
export function validateMigratedPolicyProgram(value: unknown): MigratedPolicyProgram {
  const p = object(value);
  fields(p,["version","orgId","migrationId","sourceBindingId","sourceSnapshotDigest","members","accounts","rules","tools","futureToolNames"]);
  if (p.version !== 1 || !text(p.orgId) || !text(p.migrationId) || !text(p.sourceBindingId)
    || typeof p.sourceSnapshotDigest !== "string" || !/^[a-f0-9]{64}$/u.test(p.sourceSnapshotDigest)) fail();
  for (const name of ["members", "accounts", "rules", "tools", "futureToolNames"]) {
    if (!Array.isArray(p[name]) || p[name].length > 100000) fail();
  }
  const members = (p.members as unknown[]).map(object);
  for (const m of members) fields(m,["member","sourceSubject"]);
  if (members.some(m => !text(m.member) || !text(m.sourceSubject))
    || new Set(members.map(m => m.member)).size !== members.length
    || new Set(members.map(m => m.sourceSubject)).size !== members.length) fail();
  const accounts = (p.accounts as unknown[]).map(object);
  for (const a of accounts) fields(a,["connector","sourceName","sourceSubject","scope","member","targetName","stagedName","blocked"]);
  if (accounts.some(a => !text(a.connector) || !text(a.sourceName) || !text(a.targetName) || (a.targetName as string).length > 128 || a.stagedName !== undefined && !text(a.stagedName)
    || !["org", "user"].includes(String(a.scope)) || typeof a.sourceSubject !== "string" || typeof a.member !== "string"
    || (a.scope === "org" ? a.sourceSubject !== "" || a.member !== "" : !text(a.sourceSubject) || !text(a.member) || !members.some(m => m.member === a.member)))) fail();
  for (const a of accounts) {
    if (a.blocked !== undefined) {
      const blocked = object(a.blocked);
      fields(blocked,["reason","missingScopes"]);
      if (blocked.reason !== "needs-permission-repair" || !Array.isArray(blocked.missingScopes) || !blocked.missingScopes.length
        || blocked.missingScopes.some(s => !text(s)) || new Set(blocked.missingScopes).size !== blocked.missingScopes.length) fail();
    }
  }
  for (const selector of ["source", "target"]) {
    if (new Set(accounts.map(a => JSON.stringify([a.connector, a.scope, selector === "source" ? a.sourceSubject : a.member, selector === "source" ? a.sourceName : a.targetName]))).size !== accounts.length) fail();
  }
  const rules = (p.rules as unknown[]).map(object);
  for (const r of rules) fields(r,["id","position","pattern","choice","scope","sourceSubject"]);
  if (rules.some(r => !text(r.id) || !text(r.position) || !text(r.pattern) || !Object.hasOwn(rank, String(r.choice))
    || !["org", "user"].includes(String(r.scope)) || typeof r.sourceSubject !== "string"
    || (r.scope === "org" ? r.sourceSubject !== "" : !members.some(m => m.sourceSubject === r.sourceSubject)))
    || new Set(rules.map(r => r.id)).size !== rules.length) fail();
  for (const r of rules) migratedPolicyPatternMatches(r.pattern as string, "validation");
  const tools = (p.tools as unknown[]).map(object);
  for (const t of tools) fields(t,["connector","sourceName","targetName","defaultChoice","sourceAccount","sourceSubject","scope"]);
  if (tools.some(t => !text(t.connector) || !text(t.sourceName) || !text(t.targetName) || !Object.hasOwn(rank, String(t.defaultChoice)))
    || new Set(tools.map(t => JSON.stringify([t.connector,t.targetName,t.sourceAccount,t.sourceSubject,t.scope]))).size !== tools.length) fail();
  for (const t of tools) {
    const scoped = [t.sourceAccount,t.sourceSubject,t.scope].some(v => v !== undefined);
    if (scoped && !accounts.some(a => a.connector===t.connector && a.sourceName===t.sourceAccount && a.sourceSubject===t.sourceSubject && a.scope===t.scope)) fail();
  }
  const future = (p.futureToolNames as unknown[]).map(object);
  for (const t of future) fields(t,["connector","sourcePrefix","targetPrefix"]);
  if (future.some(t => !text(t.connector) || typeof t.sourcePrefix !== "string" || typeof t.targetPrefix !== "string"
    || !/^[A-Za-z0-9_.-]{0,256}$/u.test(t.sourcePrefix) || !/^[A-Za-z0-9_.-]{0,256}$/u.test(t.targetPrefix))
    || new Set(future.map(t => JSON.stringify([t.connector,t.targetPrefix]))).size !== future.length) fail();
  return structuredClone(p) as unknown as MigratedPolicyProgram;
}
/** First match per owner, then most restrictive owner, including a caller's
 * personal preference on a shared account. Exact source addresses survive renames. */
export function migratedPolicyDecision(value: unknown, context: {
  orgId: string; connector: string; profileName: string | null; scope: "org" | "user"; member: string; tool: string;freshProfile?:FreshMigratedPolicyProfile;
}): MigratedChoice|null {
  const p = validateMigratedPolicyProgram(value);
  if (p.orgId !== context.orgId || context.profileName === null) return "block";
  const account = p.accounts.find(a => a.connector === context.connector && a.scope === context.scope
    && a.targetName === context.profileName && (a.scope === "org" || a.member === context.member));
  if(!account){
    const proof=context.freshProfile;
    if(!proof||proof.programDigest!==migratedPolicyProgramDigest(p)||!text(proof.profileId)||proof.subject!==(context.scope==="org"?"org":context.member))return "block";
    return freshMigratedPolicyDecision(p,context);
  }
  if(account.blocked)return "block";
  const tools = p.tools.filter(t => t.connector === context.connector && t.targetName === context.tool && (t.sourceAccount === undefined
    || t.sourceAccount === account.sourceName && t.sourceSubject === account.sourceSubject && t.scope === account.scope));
  if (tools.length > 1) return "block";
  const tool = tools[0];
  const prefixes = p.futureToolNames.filter(t => t.connector === context.connector && context.tool.startsWith(t.targetPrefix));
  // Ambiguous or unknown future naming can never authorize a new tool.
  if (!tool && prefixes.length !== 1) return "block";
  const sourceName = tool?.sourceName ?? `${prefixes[0]!.sourcePrefix}${context.tool.slice(prefixes[0]!.targetPrefix.length)}`;
  if (!text(sourceName)) return "block";
  const address = `${account.connector}.${account.scope}.${account.sourceName}.${sourceName}`;
  const subject = p.members.find(m => m.member === context.member)?.sourceSubject;
  const rules = [...p.rules].sort((a,b) => a.position < b.position ? -1 : a.position > b.position ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const org = rules.find(r => r.scope === "org" && migratedPolicyPatternMatches(r.pattern,address));
  const user = subject === undefined ? undefined : rules.find(r => r.scope === "user" && r.sourceSubject === subject && migratedPolicyPatternMatches(r.pattern,address));
  if (org || user) return [org,user].reduce<MigratedChoice>((best,r) => r && rank[r.choice] > rank[best] ? r.choice : best, "allow");
  // A source default was captured from trusted plugin behavior for this tool.
  // New tools must wait for a default audit, unless a retained wildcard covers them.
  return tool?.defaultChoice ?? "block";
}

/** Fresh profiles have no source account identity. Only account-independent
 * source rules apply. Unknown tool transforms consider both match/no-match
 * branches restrictively; they can never manufacture a source allow. */
function freshMigratedPolicyDecision(p:MigratedPolicyProgram,c:{connector:string;profileName:string|null;scope:"org"|"user";member:string;tool:string}):MigratedChoice|null{
  const exact=p.tools.filter(t=>t.connector===c.connector&&t.targetName===c.tool);
  const sourceNames=new Set(exact.map(t=>t.sourceName));
  const prefixes=p.futureToolNames.filter(t=>t.connector===c.connector&&c.tool.startsWith(t.targetPrefix));
  const sourceTool=sourceNames.size===1?[...sourceNames][0]:sourceNames.size===0&&prefixes.length===1?`${prefixes[0]!.sourcePrefix}${c.tool.slice(prefixes[0]!.targetPrefix.length)}`:undefined;
  const ordered=[...p.rules].sort((a,b)=>a.position<b.position?-1:a.position>b.position?1:a.id<b.id?-1:a.id>b.id?1:0);
  const subject=p.members.find(m=>m.member===c.member)?.sourceSubject;
  function owner(scope:"org"|"user",sourceSubject:string|undefined):MigratedChoice|null{
    if(sourceSubject===undefined)return null;let result:MigratedChoice|null=null,uncertain=false;
    for(const r of ordered.filter(r=>r.scope===scope&&r.sourceSubject===sourceSubject)){
      const parts=r.pattern.split(".");let match:boolean|"unknown";
      if(r.pattern==="*")match=true;
      else if(parts[0]!==c.connector||parts.length>1&&parts[1]!=="*"&&parts[1]!==c.scope)match=false;
      else if(parts.length>2&&parts[2]!=="*"){
        const captured=p.accounts.some(a=>a.connector===c.connector&&a.scope===c.scope&&a.sourceName===parts[2]);
        // Captured account-specific rules belong to that migrated lineage.
        // A future literal or a name collision remains uncertain, not an allow.
        if(captured&&parts[2]!==c.profileName)match=false;
        else if(sourceTool!==undefined&&!migratedPolicyPatternMatches(r.pattern,`${c.connector}.${c.scope}.${parts[2]}.${sourceTool}`))match=false;
        else match="unknown";
      }
      else if(sourceTool!==undefined)match=migratedPolicyPatternMatches(r.pattern,`${c.connector}.${c.scope}.__fresh_account__.${sourceTool}`);
      else if(parts.length<3)match=parts.at(-1)==="*";
      else if(parts.length===3)match=true;
      else if(parts.length===4&&parts[3]==="*")match=true;
      else match="unknown";
      if(match===false)continue;
      if(match==="unknown")uncertain=true;
      if(result===null||rank[r.choice]>rank[result])result=r.choice;
      if(match===true)break;
    }
    if(uncertain&&(result===null||rank[result]<rank.ask))return "ask";
    return result;
  }
  const decisions=[owner("org",""),owner("user",subject)].filter((v):v is MigratedChoice=>v!==null);
  if(decisions.length)return decisions.reduce((best,v)=>rank[v]>rank[best]?v:best,"allow");
  const defaults=exact.filter(t=>t.sourceAccount===undefined);
  return defaults.length===1?defaults[0]!.defaultChoice:null;
}

/** Safe authorization-gap projection for inventory. Names and credentials stay
 * in tenant state; only the reason and missing scope names are returned. */
export function migratedProfileHealth(program: MigratedPolicyProgram | null, context: {
  orgId:string;connector:string;profileName:string|null;subject:string;
}): {status:"needs-permission-repair";missingScopes:string[]} | undefined {
  if(program===null)return undefined;
  const p=validateMigratedPolicyProgram(program);
  if(p.orgId!==context.orgId)throw new MigratedPolicyError();
  const account=p.accounts.find(a=>a.connector===context.connector&&a.targetName===context.profileName
    && (a.scope==="org"?context.subject==="org":a.member===context.subject));
  return account?.blocked===undefined?undefined:{status:account.blocked.reason,missingScopes:[...account.blocked.missingScopes]};
}
