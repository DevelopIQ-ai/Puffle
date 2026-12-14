/** Migration-managed installation renewal stores token and expiry atomically. */
import {createCipheriv,createHash,randomBytes} from "node:crypto";
import {query,transaction} from "@puffle/memory";
import {embeddedExecutorKey} from "./executor-v2.ts";
import type {OrgCaller} from "./org.ts";

export async function replaceMigratedGitHubRenewal(caller:OrgCaller,input:{
  account:string;profile:string;subject:string;name:string;token:string;expiresAt:number;
},assertLease:()=>Promise<void>):Promise<boolean> {
  if(!input.token||!Number.isSafeInteger(input.expiresAt)||input.expiresAt<=Date.now()+60_000) throw Error("GitHub renewal refused.");
  const exists=(await query<{relation:string|null}>("SELECT to_regclass('puffle_executor_github_bridge_imports') AS relation"))[0]?.relation;
  if(!exists) return false;
  const key=await embeddedExecutorKey(caller);if(!key||!/^[a-f0-9]{64}$/u.test(key)) throw Error("GitHub renewal refused.");
  return transaction(async()=>{
    const rows=(await query<{account_id:string;profile_id:string;profile_name:string;member_id:string|null;connection_owner:string;
      owner:string;subject:string;method:string;name:string|null;accounts:unknown;status:string;enabled:boolean}>(`SELECT b.account_id,b.profile_id,b.profile_name,b.member_id,b.connection_owner,
      a.owner,a.method,p.subject,p.name,p.accounts,p.enabled,p.status FROM puffle_executor_github_bridge_imports b
      JOIN executor_accounts a ON a.id=b.account_id JOIN executor_installations p ON p.id=b.profile_id
      WHERE b.org_id=$1 AND b.account_id=$2 FOR UPDATE OF b,a,p`,[caller.orgId,input.account]));
    if(!rows.length) return false;
    if(rows.length!==1) throw Error("GitHub renewal refused.");
    const row=rows[0]!;
    if(!row.enabled||row.status==="removed"||row.status==="removing"||row.profile_id!==input.profile||row.profile_name!==input.name||row.name!==input.name||row.subject!==input.subject
      ||row.method!=="apiKey"||row.owner!==(input.subject==="org"?"puffle":input.subject)
      ||JSON.stringify(row.accounts)!==JSON.stringify({service:[input.account]})
      ||(row.connection_owner==="org"?input.subject!=="org":row.member_id!==input.subject)) throw Error("GitHub renewal refused.");
    await assertLease();
    const bytes=Buffer.from(key,"hex"),plain=Buffer.from(JSON.stringify({token:input.token}));
    let encrypted:Buffer;
    try {
      const nonce=randomBytes(12),cipher=createCipheriv("aes-256-gcm",bytes,nonce);cipher.setAAD(Buffer.from(input.account));
      encrypted=Buffer.concat([Buffer.from([1]),nonce,cipher.update(plain),cipher.final(),cipher.getAuthTag()]);
    } finally {bytes.fill(0);plain.fill(0);}
    const digest=createHash("sha256").update(encrypted).digest("hex");
    await query("UPDATE executor_accounts SET encrypted_credentials=$2 WHERE id=$1",[input.account,encrypted]);
    await query(`UPDATE puffle_executor_github_bridge_imports SET renewed_expires_at=$3,renewed_credentials_digest=$4
      WHERE org_id=$1 AND account_id=$2`,[caller.orgId,input.account,input.expiresAt,digest]);
    await query(`UPDATE puffle_executor_native_imports SET credentials_digest=$3 WHERE org_id=$1 AND account_id=$2`,
      [caller.orgId,input.account,digest]);
    await assertLease();return true;
  });
}
