import {randomUUID} from "node:crypto";
import type {PoolClient,QueryResultRow} from "pg";
import {query,transaction} from "./db";
import {open,seal} from "./seal";
import {browserLoginSession,completeBrowserLoginGenerationStop,fenceBrowserLoginGeneration,publishBrowserLoginGeneration} from "./browser-login-sessions";

function id(value:string,name:string):string{
  if(!value||value.length>256||/[\u0000-\u001f]/u.test(value))throw new Error(`${name} is invalid.`);
  return value;
}

export type CloudBrowserStatus="creating"|"active"|"stopped";
export type CloudBrowserProfileStatus="provisioning"|"ready"|"retiring"|"retired";

export interface CloudBrowser{
  orgId:string;sessionId:string;memberKey:string|null;
  browserId:string|null;profileId:string|null;
  profileGeneration:number|null;
  /** The shared provider browser this chat is attached to; null for a browser from before sharing. */
  personEpoch:number|null;
  status:CloudBrowserStatus;generation:number;provisioningToken:string|null;
  privateLogin?:boolean;
  /** The provider browser the model last saw in a browser tool result for this chat, or null before its first one. */
  announcedBrowserId:string|null;
  /** A tab the pane restarted that no browser tool result has reported yet. */
  tabRestartNotice?:CloudBrowserTabRestartNotice|null;
  providerTimeoutAt:Date|null;lastUsedAt:Date|null;createdAt:Date;updatedAt:Date;
}
type BrowserRow={org_id:string;session_id:string;member_key:string|null;sealed_browser_id:string|null;sealed_profile_id:string|null;profile_generation:string|number|null;person_epoch:string|number|null;status:CloudBrowserStatus;generation:string|number;provisioning_token:string|null;provider_timeout_at:Date|null;last_used_at:Date|null;created_at:Date;updated_at:Date;private_login:boolean;sealed_announced_browser_id?:string|null;tab_restart_notice?:string|null};
const browser=(row:BrowserRow):CloudBrowser=>({orgId:row.org_id,sessionId:row.session_id,memberKey:row.member_key,
  browserId:row.sealed_browser_id?open(row.sealed_browser_id):null,
  profileId:row.sealed_profile_id?open(row.sealed_profile_id):null,
  profileGeneration:row.profile_generation===null?null:Number(row.profile_generation),
  personEpoch:row.person_epoch==null?null:Number(row.person_epoch),
  status:row.status,generation:Number(row.generation),provisioningToken:row.provisioning_token,privateLogin:row.private_login,
  announcedBrowserId:row.sealed_announced_browser_id?open(row.sealed_announced_browser_id):null,
  tabRestartNotice:tabRestartNotice(row.tab_restart_notice),
  providerTimeoutAt:row.provider_timeout_at,lastUsedAt:row.last_used_at,createdAt:row.created_at,updatedAt:row.updated_at});

export interface CloudBrowserTabRestartNotice{readonly id:string;readonly generation:number;readonly page?:string}

function tabRestartNotice(raw:string|null|undefined):CloudBrowserTabRestartNotice|null{
  if(!raw)return null;
  try{
    const value=JSON.parse(raw) as {id?:unknown;generation?:unknown;page?:unknown};
    if(typeof value.id!=="string"||typeof value.generation!=="number")return null;
    return {id:value.id,generation:value.generation,...(typeof value.page==="string"?{page:value.page}:{})};
  }catch{return null;}
}

export interface CloudBrowserProfile{
  orgId:string;memberKey:string;providerProfileId:string|null;
  status:CloudBrowserProfileStatus;generation:number;provisioningToken:string;
  lastBrowserStoppedAt:Date|null;
  /** 0 marks a row from before the profile lifecycle; its first use resets it. */
  profileEpoch:number;
  /** The point after which the last stop's save counts as landed. */
  settledAt:Date|null;
  /** Set while the member's departure is being carried out. */
  departingAt:Date|null;
  retirementId:string|null;
  retirementDecision:CloudBrowserProfileRetirementDecision|null;
  retirementStartedAt:Date|null;
  retirementConfirmedAt:Date|null;
  retirementCompletedAt:Date|null;
  retirementLastErrorCode:string|null;
}
export interface CloudBrowserProfileRetirementDecision{
  profileGeneration:number;
  ownerPrincipalId:string;
  wantedSites:Array<{site:string;freshConfirmationId:string;freshVerifiedVersion:number;freshVerifiedRemovalEpoch:number}>;
  resetRemaining:boolean;
}
type ProfileRow={org_id:string;member_key:string;sealed_provider_profile_id:string|null;status:CloudBrowserProfileStatus;generation:string|number;provisioning_token:string;last_browser_stopped_at:Date|null;profile_epoch:number;settled_at:Date|null;departing_at:Date|null;retirement_id:string|null;retirement_decision:CloudBrowserProfileRetirementDecision|null;retirement_started_at:Date|null;retirement_confirmed_at:Date|null;retirement_completed_at:Date|null;retirement_last_error_code:string|null};
const profile=(row:ProfileRow):CloudBrowserProfile=>({orgId:row.org_id,memberKey:row.member_key,
  providerProfileId:row.sealed_provider_profile_id?open(row.sealed_provider_profile_id):null,
  status:row.status,generation:Number(row.generation),provisioningToken:row.provisioning_token,
  lastBrowserStoppedAt:row.last_browser_stopped_at,profileEpoch:Number(row.profile_epoch),
  settledAt:row.settled_at,departingAt:row.departing_at,retirementId:row.retirement_id,
  retirementDecision:row.retirement_decision,retirementStartedAt:row.retirement_started_at,
  retirementConfirmedAt:row.retirement_confirmed_at,retirementCompletedAt:row.retirement_completed_at,
  retirementLastErrorCode:row.retirement_last_error_code});

export type CloudPersonBrowserStatus="creating"|"active"|"stopping"|"stopped";
/** The one shared provider browser of a (org, member), which every chat of that member attaches to. */
export interface CloudPersonBrowser{
  orgId:string;memberKey:string;browserId:string|null;profileGeneration:number|null;
  status:CloudPersonBrowserStatus;epoch:number;provisioningToken:string|null;
  providerTimeoutAt:Date|null;createdAt:Date;updatedAt:Date;
}
type PersonRow={org_id:string;member_key:string;sealed_browser_id:string|null;profile_generation:string|number|null;status:CloudPersonBrowserStatus;epoch:string|number;provisioning_token:string|null;provider_timeout_at:Date|null;created_at:Date;updated_at:Date};
const person=(row:PersonRow):CloudPersonBrowser=>({orgId:row.org_id,memberKey:row.member_key,
  browserId:row.sealed_browser_id?open(row.sealed_browser_id):null,
  profileGeneration:row.profile_generation===null?null:Number(row.profile_generation),
  status:row.status,epoch:Number(row.epoch),provisioningToken:row.provisioning_token,
  providerTimeoutAt:row.provider_timeout_at,createdAt:row.created_at,updatedAt:row.updated_at});

export async function cloudPersonBrowser(orgId:string,memberKey:string):Promise<CloudPersonBrowser|null>{
  const row=(await query<PersonRow>("SELECT * FROM cloud_person_browsers WHERE org_id=$1 AND member_key=$2",
    [id(orgId,"org id"),id(memberKey,"member key")]))[0];
  return row?person(row):null;
}

/** The member's saved logins, or the in-flight claim to make one. */
export async function cloudBrowserProfile(orgId:string,memberKey:string):Promise<CloudBrowserProfile|null>{
  const row=(await query<ProfileRow>("SELECT * FROM cloud_browser_profiles WHERE org_id=$1 AND member_key=$2",
    [id(orgId,"org id"),id(memberKey,"member key")]))[0];
  return row?profile(row):null;
}

/** One provisioner at a time: first write wins; a stuck claim is reclaimed after two minutes. */
export async function claimCloudBrowserProfile(orgId:string,memberKey:string):Promise<{claimed:boolean;profile:CloudBrowserProfile}>{
  const token=randomUUID();
  const rows=await query<ProfileRow>(`INSERT INTO cloud_browser_profiles (org_id,member_key,status,provisioning_token)
    VALUES ($1,$2,'provisioning',$3) ON CONFLICT (org_id,member_key) DO NOTHING RETURNING *`,
    [id(orgId,"org id"),id(memberKey,"member key"),token]);
  let row=rows[0];
  if(!row){
    row=(await query<ProfileRow>(`UPDATE cloud_browser_profiles SET provisioning_token=$3,updated_at=now()
      WHERE org_id=$1 AND member_key=$2 AND status='provisioning' AND updated_at<=now()-interval '2 minutes' RETURNING *`,
      [orgId,memberKey,token]))[0];
    if(row)return {claimed:true,profile:profile(row)};
    row=(await query<ProfileRow>("SELECT * FROM cloud_browser_profiles WHERE org_id=$1 AND member_key=$2",[orgId,memberKey]))[0];
    if(!row)throw new Error("cloud browser profile claim could not be recovered.");
  }
  return {claimed:Boolean(rows[0]),profile:profile(row)};
}

export async function completeCloudBrowserProfile(orgId:string,memberKey:string,token:string,providerProfileId:string):Promise<CloudBrowserProfile|null>{
  const rows=await query<ProfileRow>(`UPDATE cloud_browser_profiles SET sealed_provider_profile_id=$4,status='ready',profile_epoch=1,updated_at=now()
    WHERE org_id=$1 AND member_key=$2 AND provisioning_token=$3 AND status='provisioning' RETURNING *`,
    [id(orgId,"org id"),id(memberKey,"member key"),id(token,"provisioning token"),seal(id(providerProfileId,"provider profile id"))]);
  return rows[0]?profile(rows[0]):null;
}

/**
 * Resets a profile row from before the profile lifecycle (epoch 0, including
 * the retiring and retired states) into a fresh provisioning claim, so a login
 * saved months ago never comes back. The generation bump makes every browser
 * bound to the old profile unusable. Returns the old provider profile id for
 * the caller to delete, or null when the row is not a legacy row.
 */
export async function resetLegacyCloudBrowserProfile(orgId:string,memberKey:string):Promise<{previousProviderProfileId:string|null;profile:CloudBrowserProfile}|null>{
  const token=randomUUID();
  return transaction(async client=>{
    const found=(await client.query<ProfileRow>(`SELECT * FROM cloud_browser_profiles WHERE org_id=$1 AND member_key=$2
      AND profile_epoch=0 AND departing_at IS NULL AND status IN ('ready','retiring','retired') FOR UPDATE`,[id(orgId,"org id"),id(memberKey,"member key")])).rows[0];
    if(!found)return null;
    const updated=(await client.query<ProfileRow>(`UPDATE cloud_browser_profiles SET status='provisioning',provisioning_token=$3,
      sealed_provider_profile_id=NULL,generation=generation+1,profile_epoch=1,last_browser_stopped_at=NULL,settled_at=NULL,
      retirement_id=NULL,retirement_decision=NULL,retirement_started_at=NULL,retirement_confirmed_at=NULL,retirement_completed_at=NULL,
      retirement_last_error_code=NULL,retirement_claim_token=NULL,retirement_claimed_at=NULL,updated_at=now()
      WHERE org_id=$1 AND member_key=$2 RETURNING *`,[orgId,memberKey,token])).rows[0]!;
    return {previousProviderProfileId:found.sealed_provider_profile_id?open(found.sealed_provider_profile_id):null,profile:profile(updated)};
  });
}

/**
 * Marks the stop at `stoppedAt` as settled: its save landed or the settle
 * deadline passed. A newer stop leaves the marker alone, so its own save still
 * gets waited on. The match allows a millisecond because the caller read the
 * time as a JavaScript date and the database keeps microseconds.
 */
export async function markCloudBrowserProfileSettled(orgId:string,memberKey:string,stoppedAt:Date):Promise<boolean>{
  return (await query(`UPDATE cloud_browser_profiles SET settled_at=now(),updated_at=now()
    WHERE org_id=$1 AND member_key=$2 AND last_browser_stopped_at BETWEEN $3::timestamptz-interval '1 millisecond' AND $3::timestamptz+interval '1 millisecond' RETURNING org_id`,
    [id(orgId,"org id"),id(memberKey,"member key"),stoppedAt])).length===1;
}

/**
 * Marks the member's profile as departing, so no new browser can attach it
 * while the runtime stops their browser and deletes the profile. Returns the
 * row, or null when the member has no profile. Repeating it is harmless.
 */
export async function markCloudBrowserProfileDeparting(orgId:string,memberKey:string):Promise<CloudBrowserProfile|null>{
  const rows=await query<ProfileRow>(`UPDATE cloud_browser_profiles SET departing_at=COALESCE(departing_at,now()),updated_at=now()
    WHERE org_id=$1 AND member_key=$2 RETURNING *`,[id(orgId,"org id"),id(memberKey,"member key")]);
  return rows[0]?profile(rows[0]):null;
}

/** A member who rejoined before cleanup finished keeps their profile. */
export async function clearCloudBrowserProfileDeparting(orgId:string,memberKey:string):Promise<void>{
  await query("UPDATE cloud_browser_profiles SET departing_at=NULL,updated_at=now() WHERE org_id=$1 AND member_key=$2",[id(orgId,"org id"),id(memberKey,"member key")]);
}

/** Drops the row of a departed member once the provider confirmed the profile is gone, so a rejoin starts with a new profile. */
export async function removeDepartedCloudBrowserProfile(orgId:string,memberKey:string):Promise<boolean>{
  return (await query(`DELETE FROM cloud_browser_profiles WHERE org_id=$1 AND member_key=$2 AND departing_at IS NOT NULL RETURNING org_id`,
    [id(orgId,"org id"),id(memberKey,"member key")])).length===1;
}

/**
 * Stamps the member's last browser stop on the profile row, whatever session
 * stopped it, so the next provision on any session can wait for the provider's
 * asynchronous save to land. Fenced to the profile the stopped browser
 * carried: a rotated or recreated profile row ignores a stale stamp. The
 * stored id is ciphertext, so the match is opened here and the write is fenced
 * to that same ciphertext. A row rotated between the read and the write still
 * misses.
 */
export async function markCloudBrowserProfileStopped(orgId:string,memberKey:string,providerProfileId:string,finishedAt?:Date):Promise<boolean>{
  const row=(await query<ProfileRow>("SELECT * FROM cloud_browser_profiles WHERE org_id=$1 AND member_key=$2",
    [id(orgId,"org id"),id(memberKey,"member key")]))[0];
  if(row===undefined||row.sealed_provider_profile_id===null)return false;
  if(open(row.sealed_provider_profile_id)!==id(providerProfileId,"provider profile id"))return false;
  /* GREATEST keeps the marker monotonic: a stamp whose write lands after a
     newer stop's must not move it backward and hide the pending save. */
  // An expired provider browser ended before we noticed it. Keep that verified
  // boundary, with the current time as the conservative fallback.
  const stoppedAt=finishedAt&&Number.isFinite(finishedAt.getTime())&&finishedAt.getTime()<=Date.now()?finishedAt:null;
  return (await query(`UPDATE cloud_browser_profiles SET last_browser_stopped_at=GREATEST(COALESCE(last_browser_stopped_at,'-infinity'::timestamptz),COALESCE($4::timestamptz,now())),updated_at=now()
    WHERE org_id=$1 AND member_key=$2 AND sealed_provider_profile_id=$3 RETURNING org_id`,
    [orgId,memberKey,row.sealed_provider_profile_id,stoppedAt])).length===1;
}

/** A failed provision drops the claim so the next call tries again. */
export async function failCloudBrowserProfile(orgId:string,memberKey:string,token:string):Promise<boolean>{
  return (await query(`DELETE FROM cloud_browser_profiles WHERE org_id=$1 AND member_key=$2
    AND provisioning_token=$3 AND status='provisioning' AND sealed_provider_profile_id IS NULL RETURNING org_id`,
    [id(orgId,"org id"),id(memberKey,"member key"),id(token,"provisioning token")])).length===1;
}

/** The session computer's live cloud browser, when one is still bound and has not timed out. */
export async function activeCloudBrowser(orgId:string,sessionId:string):Promise<CloudBrowser|null>{
  const row=(await query<BrowserRow>(`SELECT * FROM cloud_browsers WHERE org_id=$1 AND session_id=$2 AND status='active'`,
    [id(orgId,"org id"),id(sessionId,"session id")]))[0];
  return row?browser(row):null;
}

export async function cloudBrowser(orgId:string,sessionId:string):Promise<CloudBrowser|null>{
  const row=(await query<BrowserRow>("SELECT * FROM cloud_browsers WHERE org_id=$1 AND session_id=$2",
    [id(orgId,"org id"),id(sessionId,"session id")]))[0];
  return row?browser(row):null;
}

/** Private browsers owned by this person in this workspace, including an
 * in-flight provider allocation. Removal callers use this scoped inventory to
 * stop every browser that may have received the person's saved site copies. */
export async function privateCloudBrowsersForMember(orgId:string,memberKey:string):Promise<CloudBrowser[]>{
  const rows=await query<BrowserRow>(`SELECT * FROM cloud_browsers
    WHERE org_id=$1 AND member_key=$2 AND private_login=true AND status<>'stopped'
    ORDER BY session_id`,[id(orgId,"org id"),id(memberKey,"member key")]);
  return rows.map(browser);
}

export type CloudBrowserClaimBusy="starting"|"stopping"|"settling";
/** A stop that was claimed and never stamped, or a start that never finished, stops blocking claims after this long. */
const PROFILE_STOP_INTENT_MS=2*60_000;

/** What a won claim must do about the shared browser: start it, or join the live one. */
/**
 * A starter that takes over a start or stop that never finished gets
 * `previousBrowserId`: that provider browser may still be running on the
 * profile, so the starter must stop it before it creates another.
 */
export type CloudBrowserPersonRole={role:"starter";epoch:number;token:string;previousBrowserId?:string}|{role:"attacher";epoch:number;browserId:string;providerTimeoutAt:Date|null};

export type CloudBrowserProvisionClaim={claimed:boolean;token:string|null;browser:CloudBrowser};
export type CloudBrowserProfileClaim=
  |{claimed:true;token:string;browser:CloudBrowser;person:CloudBrowserPersonRole}
  |{claimed:false;token:null;browser:CloudBrowser}
  |{claimed:false;token:null;browser:null;busy:CloudBrowserClaimBusy;stoppedAt?:Date;settleRemainingMs?:number};
export type CloudBrowserProfileBinding={memberKey:string;profileId:string;profileGeneration:number;settleMs?:number};

/**
 * Reserves a provision slot and its exact profile generation. The short row
 * transaction ends before the provider create call.
 *
 * With a profile binding, the claim also decides how this chat gets the
 * member's shared browser, inside the profile row's lock. When a live browser
 * exists on this profile generation, the chat attaches to it. When none is
 * live, the chat becomes the starter and no other chat can start one until it
 * finishes. A refusal names the reason in `busy`: another chat is starting the
 * browser, a stop is unconfirmed, or the last stop's save has not settled.
 * `settleMs` is how long after a stop the save counts as unsettled.
 */
export async function claimCloudBrowserProvision(orgId:string,sessionId:string):Promise<CloudBrowserProvisionClaim>;
export async function claimCloudBrowserProvision(orgId:string,sessionId:string,profileBinding:CloudBrowserProfileBinding):Promise<CloudBrowserProfileClaim>;
export async function claimCloudBrowserProvision(orgId:string,sessionId:string,profileBinding?:CloudBrowserProfileBinding):Promise<CloudBrowserProvisionClaim|CloudBrowserProfileClaim>{
  const token=randomUUID();
  const work=async(client:PoolClient|null):Promise<CloudBrowserProvisionClaim|CloudBrowserProfileClaim>=>{
    const run=async<Row extends QueryResultRow>(sql:string,values:unknown[]):Promise<Row[]>=>client
      ?(await client.query<Row>(sql,values)).rows
      :await query<Row>(sql,values);
    let personRole:CloudBrowserPersonRole|null=null;
    if(profileBinding){
      const profiles=await run<ProfileRow>(`SELECT * FROM cloud_browser_profiles WHERE org_id=$1 AND member_key=$2 FOR UPDATE`,[orgId,profileBinding.memberKey]);
      const selected=profiles[0];
      if(!selected||selected.status!=="ready"||Number(selected.generation)!==profileBinding.profileGeneration
          ||selected.sealed_provider_profile_id===null||open(selected.sealed_provider_profile_id)!==profileBinding.profileId){
        throw new Error("Cloud browser profile is no longer available for new browsers.");
      }
      if(selected.departing_at!==null)throw new Error("Cloud browser profile is departing.");
      /* The database clock stamped these times, so it also reads the elapsed time. */
      const now=(await run<{t:Date}>("SELECT now() AS t",[]))[0]!.t.getTime();
      await run(`INSERT INTO cloud_person_browsers (org_id,member_key,status,epoch) VALUES ($1,$2,'stopped',0) ON CONFLICT (org_id,member_key) DO NOTHING`,[orgId,profileBinding.memberKey]);
      const shared=(await run<PersonRow>(`SELECT * FROM cloud_person_browsers WHERE org_id=$1 AND member_key=$2 FOR UPDATE`,[orgId,profileBinding.memberKey]))[0]!;
      const fresh=(at:Date)=>now-at.getTime()<PROFILE_STOP_INTENT_MS;
      const live=shared.status==="active"&&shared.sealed_browser_id!==null&&Number(shared.profile_generation)===profileBinding.profileGeneration
        &&(shared.provider_timeout_at===null||shared.provider_timeout_at.getTime()>now);
      if(live){
        personRole={role:"attacher",epoch:Number(shared.epoch),browserId:open(shared.sealed_browser_id!),providerTimeoutAt:shared.provider_timeout_at};
      }else if(shared.status==="stopping"&&fresh(shared.updated_at)){
        return {claimed:false,token:null,browser:null,busy:"stopping"};
      }else if(shared.status==="creating"&&fresh(shared.updated_at)){
        return {claimed:false,token:null,browser:null,busy:"starting"};
      }else{
        const stoppedAt=selected.last_browser_stopped_at;
        if(stoppedAt!==null&&(selected.settled_at===null||selected.settled_at.getTime()<stoppedAt.getTime())
            &&now-stoppedAt.getTime()<(profileBinding.settleMs??0)){
          return {claimed:false,token:null,browser:null,busy:"settling",stoppedAt,settleRemainingMs:(profileBinding.settleMs??0)-(now-stoppedAt.getTime())};
        }
        /* A start or stop that was recorded against a provider browser and never confirmed
           leaves that browser possibly running. Elapsed time does not prove it stopped. */
        const unfinished=(shared.status==="creating"||shared.status==="stopping")&&shared.sealed_browser_id!==null;
        personRole={role:"starter",epoch:Number(shared.epoch)+1,token,...(unfinished?{previousBrowserId:open(shared.sealed_browser_id!)}:{})};
      }
    }
    const epoch=personRole?.epoch??null;
    const rows=await run<BrowserRow>(`INSERT INTO cloud_browsers (org_id,session_id,status,provisioning_token,member_key,sealed_profile_id,profile_generation,person_epoch)
      VALUES ($1,$2,'creating',$3,$4,$5,$6,$7) ON CONFLICT (org_id,session_id) DO NOTHING RETURNING *`,
      [id(orgId,"org id"),id(sessionId,"session id"),token,profileBinding?.memberKey??null,profileBinding?seal(profileBinding.profileId):null,profileBinding?.profileGeneration??null,epoch]);
    let claimedRow:BrowserRow|undefined=rows[0];
    if(!claimedRow){
      claimedRow=(await run<BrowserRow>(`UPDATE cloud_browsers SET status='creating',provisioning_token=$3,sealed_browser_id=NULL,provider_timeout_at=NULL,
        generation=generation+1,updated_at=now(),member_key=$4,sealed_profile_id=$5,profile_generation=$6,person_epoch=$7
        WHERE org_id=$1 AND session_id=$2
        AND (status='stopped' OR (status='creating' AND sealed_browser_id IS NULL AND updated_at<=now()-interval '2 minutes')) RETURNING *`,
        [orgId,sessionId,token,profileBinding?.memberKey??null,profileBinding?seal(profileBinding.profileId):null,profileBinding?.profileGeneration??null,epoch]))[0];
    }
    if(claimedRow){
      if(personRole?.role==="starter"){
        /* Recorded only now that this chat owns its row, so a lost claim leaves the shared row untouched. */
        /* The old binding stays until the starter confirms that browser is stopped, so a failed stop is retried by the next start. */
        await run(`UPDATE cloud_person_browsers SET status='creating',epoch=$3,provisioning_token=$4,sealed_browser_id=CASE WHEN $6::boolean THEN sealed_browser_id ELSE NULL END,profile_generation=$5,provider_timeout_at=NULL,updated_at=now()
          WHERE org_id=$1 AND member_key=$2`,[orgId,profileBinding!.memberKey,personRole.epoch,token,profileBinding!.profileGeneration,personRole.previousBrowserId!==undefined]);
      }
      if(personRole)return {claimed:true,token,browser:browser(claimedRow),person:personRole};
      return {claimed:true,token,browser:browser(claimedRow)};
    }
    const row=(await run<BrowserRow>("SELECT * FROM cloud_browsers WHERE org_id=$1 AND session_id=$2",[orgId,sessionId]))[0];
    if(!row)throw new Error("cloud browser provision claim could not be recovered.");
    return {claimed:false,token:null,browser:browser(row)};
  };
  return profileBinding?transaction(client=>work(client)):work(null);
}

/** The starter records the provider browser as soon as the provider answers, before publishing it. */
export async function recordCloudPersonBrowserAllocation(orgId:string,memberKey:string,token:string,browserId:string,providerTimeoutAt:Date|null):Promise<boolean>{
  return (await query(`UPDATE cloud_person_browsers SET sealed_browser_id=$4,provider_timeout_at=$5,updated_at=now()
    WHERE org_id=$1 AND member_key=$2 AND provisioning_token=$3 AND status='creating' RETURNING org_id`,
    [id(orgId,"org id"),id(memberKey,"member key"),id(token,"provisioning token"),seal(id(browserId,"provider browser id")),providerTimeoutAt])).length===1;
}

/** Publishes the starter's browser so other chats can attach. */
export async function completeCloudPersonBrowser(orgId:string,memberKey:string,token:string):Promise<CloudPersonBrowser|null>{
  const rows=await query<PersonRow>(`UPDATE cloud_person_browsers SET status='active',provisioning_token=NULL,updated_at=now()
    WHERE org_id=$1 AND member_key=$2 AND provisioning_token=$3 AND status='creating' AND sealed_browser_id IS NOT NULL RETURNING *`,
    [id(orgId,"org id"),id(memberKey,"member key"),id(token,"provisioning token")]);
  return rows[0]?person(rows[0]):null;
}

/** A failed start frees the shared row so the next chat can start the browser. */
export async function failCloudPersonBrowser(orgId:string,memberKey:string,token:string):Promise<boolean>{
  return (await query(`UPDATE cloud_person_browsers SET status='stopped',provisioning_token=NULL,sealed_browser_id=NULL,provider_timeout_at=NULL,updated_at=now()
    WHERE org_id=$1 AND member_key=$2 AND provisioning_token=$3 AND status='creating' RETURNING org_id`,
    [id(orgId,"org id"),id(memberKey,"member key"),id(token,"provisioning token")])).length===1;
}

/** The provider no longer has this browser: every chat attached to it is on a dead browser. */
export async function markCloudPersonBrowserGone(orgId:string,memberKey:string,epoch:number):Promise<boolean>{
  return (await query(`UPDATE cloud_person_browsers SET status='stopped',provisioning_token=NULL,sealed_browser_id=NULL,provider_timeout_at=NULL,updated_at=now()
    WHERE org_id=$1 AND member_key=$2 AND epoch=$3 AND status IN ('active','stopping') RETURNING org_id`,
    [id(orgId,"org id"),id(memberKey,"member key"),epoch])).length===1;
}

/**
 * Decides, under the shared row's lock, whether a chat leaving the browser is
 * the last one. The last chat out moves the row to stopping, so a chat that
 * arrives meanwhile is told to wait instead of attaching to a browser that is
 * about to stop. With `force`, the row moves to stopping whatever is attached,
 * for a lifetime restart, a departure or a dead browser.
 */
export async function beginCloudPersonBrowserStop(orgId:string,memberKey:string,epoch:number,leavingSessionId:string|null,force=false):Promise<{last:boolean;browserId:string|null;attached:CloudBrowser[]}>{
  return transaction(async client=>{
    const shared=(await client.query<PersonRow>(`SELECT * FROM cloud_person_browsers WHERE org_id=$1 AND member_key=$2 FOR UPDATE`,[id(orgId,"org id"),id(memberKey,"member key")])).rows[0];
    if(!shared||Number(shared.epoch)!==epoch||shared.status!=="active")return {last:false,browserId:null,attached:[]};
    const others=(await client.query<BrowserRow>(`SELECT * FROM cloud_browsers WHERE org_id=$1 AND member_key=$2 AND person_epoch=$3
      AND status IN ('creating','active') AND session_id IS DISTINCT FROM $4 ORDER BY session_id`,[orgId,memberKey,epoch,leavingSessionId])).rows;
    if(others.length>0&&!force)return {last:false,browserId:null,attached:[]};
    await client.query(`UPDATE cloud_person_browsers SET status='stopping',updated_at=now() WHERE org_id=$1 AND member_key=$2`,[orgId,memberKey]);
    return {last:true,browserId:shared.sealed_browser_id?open(shared.sealed_browser_id):null,attached:others.map(browser)};
  });
}

/** The provider confirmed the stop. */
export async function finishCloudPersonBrowserStop(orgId:string,memberKey:string,epoch:number):Promise<boolean>{
  return (await query(`UPDATE cloud_person_browsers SET status='stopped',sealed_browser_id=NULL,provider_timeout_at=NULL,provisioning_token=NULL,updated_at=now()
    WHERE org_id=$1 AND member_key=$2 AND epoch=$3 AND status='stopping' RETURNING org_id`,
    [id(orgId,"org id"),id(memberKey,"member key"),epoch])).length===1;
}

/** The provider did not confirm the stop: the browser may still run, so chats can attach to it again. */
export async function abortCloudPersonBrowserStop(orgId:string,memberKey:string,epoch:number):Promise<boolean>{
  return (await query(`UPDATE cloud_person_browsers SET status='active',updated_at=now()
    WHERE org_id=$1 AND member_key=$2 AND epoch=$3 AND status='stopping' RETURNING org_id`,
    [id(orgId,"org id"),id(memberKey,"member key"),epoch])).length===1;
}

/** Shared browsers with no chat attached, or past their provider deadline: nobody will stop them but the sweep. */
export async function abandonedCloudPersonBrowsers(orgId:string,before:Date):Promise<CloudPersonBrowser[]>{
  const rows=await query<PersonRow>(`SELECT p.* FROM cloud_person_browsers p WHERE p.org_id=$1 AND p.status='active' AND p.updated_at<=$2
    AND (NOT EXISTS (SELECT 1 FROM cloud_browsers b WHERE b.org_id=p.org_id AND b.member_key=p.member_key AND b.person_epoch=p.epoch AND b.status IN ('creating','active'))
      OR (p.provider_timeout_at IS NOT NULL AND p.provider_timeout_at<=now()))`,[id(orgId,"org id"),before]);
  return rows.map(person);
}

/** Persists a successful provider allocation before publishing it as active. */
export async function recordCloudBrowserProvisionAllocation(input:{orgId:string;sessionId:string;token:string;browserId:string}):Promise<boolean>{
  return (await query(`UPDATE cloud_browsers SET sealed_browser_id=$4,updated_at=now()
    WHERE org_id=$1 AND session_id=$2 AND provisioning_token=$3 AND status='creating' RETURNING org_id`,
  [id(input.orgId,"org id"),id(input.sessionId,"session id"),id(input.token,"provisioning token"),seal(id(input.browserId,"provider browser id"))])).length===1;
}

/** Finishes a won claim only if its immutable reservation still names the exact
 * owner, profile id, and generation. Only provider identifiers persist: bearer
 * endpoints are fetched from the provider on demand and are never stored.
 */
export async function completeCloudBrowserProvision(input:{orgId:string;sessionId:string;memberKey:string;token:string;browserId:string;profileId:string|null;profileGeneration?:number|null;personEpoch?:number|null;providerTimeoutAt:Date|null;privateLogin?:boolean}):Promise<CloudBrowser|null>{
  /* created_at is this generation's birth, not the row's first insert: mark
     offsets and the recording's started_at measure from when the provider
     browser actually came up. */
  const orgId=id(input.orgId,"org id");
  const sessionId=id(input.sessionId,"session id");
  const token=id(input.token,"provisioning token");
  const memberKey=id(input.memberKey,"member key");
  const browserId=id(input.browserId,"provider browser id");
  const profileId=input.profileId===null?null:id(input.profileId,"provider profile id");
  const profileGeneration=input.profileGeneration??null;
  const personEpoch=input.personEpoch??null;
  const rows=await transaction(async client=>{
    const selected=await client.query<BrowserRow>(`SELECT * FROM cloud_browsers
      WHERE org_id=$1 AND session_id=$2 AND provisioning_token=$3 AND status='creating' FOR UPDATE`,[orgId,sessionId,token]);
    const reserved=selected.rows[0];
    if(!reserved)return [];
    if(profileId===null){
      if(reserved.member_key!==null||reserved.sealed_profile_id!==null||reserved.profile_generation!==null)return [];
    }else if(reserved.member_key!==memberKey||reserved.sealed_profile_id===null
        ||open(reserved.sealed_profile_id)!==profileId||profileGeneration===null
        ||Number(reserved.profile_generation)!==profileGeneration){
      return [];
    }
    return (await client.query<BrowserRow>(`UPDATE cloud_browsers SET sealed_browser_id=$4,
      sealed_profile_id=$5,profile_generation=$9::bigint,person_epoch=$10::bigint,status='active',provider_timeout_at=$6,member_key=$7,private_login=$8,last_used_at=now(),created_at=now(),updated_at=now()
      WHERE org_id=$1 AND session_id=$2 AND provisioning_token=$3 AND status='creating'
        AND (($5::text IS NULL AND member_key IS NULL AND profile_generation IS NULL)
          OR ($5::text IS NOT NULL AND member_key=$7 AND profile_generation=$9::bigint)) RETURNING *`,
    [orgId,sessionId,token,seal(browserId),profileId===null?null:seal(profileId),input.providerTimeoutAt,memberKey,input.privateLogin??false,profileGeneration,personEpoch])).rows;
  });
  if(!rows[0])return null;
  const result=browser(rows[0]);
  const authority=input.privateLogin?await browserLoginSession(input.orgId,input.sessionId,input.memberKey):null;
  if(authority&&!await publishBrowserLoginGeneration(input.orgId,input.sessionId,input.memberKey,result.generation)){
    // Keep the provider binding live until the caller confirms its exact
    // stop. Marking this row stopped here would make an owner removal look
    // complete while a late allocation could still be running.
    return null;
  }
  return result;
}

/** A failed provision returns the row to stopped so a later call retries cleanly. */
export async function failCloudBrowserProvision(orgId:string,sessionId:string,token:string):Promise<boolean>{
  return (await query(`UPDATE cloud_browsers SET status='stopped',provisioning_token=NULL,updated_at=now()
    WHERE org_id=$1 AND session_id=$2 AND provisioning_token=$3 AND status='creating' RETURNING org_id`,
    [id(orgId,"org id"),id(sessionId,"session id"),id(token,"provisioning token")])).length===1;
}

/** The browser is gone: only the provider ids stay for the record. A stop is fenced to the generation it read, so a late stop cannot mark a newer provision's row stopped. */
export async function markCloudBrowserStopped(orgId:string,sessionId:string,generation:number,stoppedGeneration=generation):Promise<CloudBrowser|null>{
  const current=await cloudBrowser(orgId,sessionId);
  if(!current||current.generation!==generation)return null;
  if(current.status==='stopped'){
    if(current.privateLogin&&current.memberKey){
      await completeBrowserLoginGenerationStop(orgId,sessionId,current.memberKey,stoppedGeneration);
    }
    return null;
  }
  if(current.privateLogin&&current.memberKey){
    const authority=await browserLoginSession(orgId,sessionId,current.memberKey);
    if(authority&&authority.browserGeneration!==null&&authority.browserGeneration!==generation)return null;
    if(authority?.browserGeneration===generation&&!await fenceBrowserLoginGeneration(orgId,sessionId,current.memberKey,generation))return null;
  }
  const rows=await query<BrowserRow>(`UPDATE cloud_browsers SET status='stopped',
    provisioning_token=NULL,generation=generation+1,updated_at=now()
    WHERE org_id=$1 AND session_id=$2 AND status<>'stopped' AND generation=$3 RETURNING *`,
    [id(orgId,"org id"),id(sessionId,"session id"),generation]);
  if(rows[0]&&current.privateLogin&&current.memberKey){
    await completeBrowserLoginGenerationStop(orgId,sessionId,current.memberKey,stoppedGeneration);
  }
  if(rows[0])await clearCloudBrowserTabs(orgId,sessionId);
  return rows[0]?browser(rows[0]):null;
}

/** A drive call is the activity the idle cutoff measures; watching the live view is not. The touch is fenced to the generation the caller read: a stop-and-replace between read and touch makes it miss, so the drive never adopts a dying browser or refreshes a replacement's timer. False when no live row was touched: an idle sweep's claim may already own it. */
export async function touchCloudBrowser(orgId:string,sessionId:string,generation:number):Promise<boolean>{
  return (await query(`UPDATE cloud_browsers SET last_used_at=now() WHERE org_id=$1 AND session_id=$2 AND status='active' AND generation=$3 RETURNING org_id`,
    [id(orgId,"org id"),id(sessionId,"session id"),generation])).length===1;
}

/** Active browsers untouched since the cutoff. A pre-column row counts by its creation time. */
export async function idleCloudBrowsers(orgId:string,idleBefore:Date):Promise<CloudBrowser[]>{
  const rows=await query<BrowserRow>(`SELECT * FROM cloud_browsers WHERE org_id=$1 AND status='active'
    AND COALESCE(last_used_at,created_at)<=$2`,[id(orgId,"org id"),idleBefore]);
  return rows.map(browser);
}

/** Claims an idle browser for stopping. A drive or re-provision after listing makes the claim lose. */
export async function claimIdleCloudBrowserStop(orgId:string,sessionId:string,generation:number,idleBefore:Date,closingToken?:string):Promise<CloudBrowser|null>{
  const current=await cloudBrowser(orgId,sessionId);
  if(!current||current.status!=='active'||current.generation!==generation)return null;
  let fencedPrincipal:string|null=null;
  let fencedRevision:number|null=null;
  if(current.privateLogin&&current.memberKey){
    const authority=await browserLoginSession(orgId,sessionId,current.memberKey);
    if(authority&&authority.browserGeneration!==null&&authority.browserGeneration!==generation)return null;
    if(authority?.browserGeneration===generation){
      fencedRevision=await fenceBrowserLoginGeneration(orgId,sessionId,current.memberKey,generation,closingToken);
      if(fencedRevision===null)return null;
      fencedPrincipal=current.memberKey;
    }
  }
  const rows=await query<BrowserRow>(`UPDATE cloud_browsers SET status='stopped',provisioning_token=NULL,
    generation=generation+1,updated_at=now()
    WHERE org_id=$1 AND session_id=$2 AND status='active' AND generation=$3
      AND COALESCE(last_used_at,created_at)<=$4 RETURNING *`,
    [id(orgId,"org id"),id(sessionId,"session id"),generation,idleBefore]);
  if(!rows[0]&&fencedPrincipal&&fencedRevision!==null)await publishBrowserLoginGeneration(orgId,sessionId,fencedPrincipal,generation,true,fencedRevision);
  /* The claim leaves the chat's tab records in place. The sweep closes those tabs, or
     the provider stop ends them, and only then clears the records, so a chat that
     leaves while others keep the browser never leaves tabs nobody can reach. */
  return rows[0]?browser(rows[0]):null;
}

/** A provider stop that could not be confirmed releases the idle claim so the next sweep retries the same browser instead of leaking it until the provider ceiling. False when the row was re-provisioned meanwhile: the release must not resurrect over a newer browser. */
export async function releaseIdleCloudBrowserStop(orgId:string,sessionId:string,generation:number):Promise<boolean>{
  const rows=await query<BrowserRow>(`UPDATE cloud_browsers SET status='active',generation=generation+1,updated_at=now()
    WHERE org_id=$1 AND session_id=$2 AND status='stopped' AND generation=$3 RETURNING *`,
    [id(orgId,"org id"),id(sessionId,"session id"),generation]);
  if(!rows[0])return false;
  const released=browser(rows[0]);
  const authority=released.privateLogin&&released.memberKey?await browserLoginSession(orgId,sessionId,released.memberKey):null;
  // An unconfirmed private stop retains its fence. The active row is kept only
  // so a later stop can retry the same provider resource, never for new work.
  if(authority?.stoppingGeneration!=null)return true;
  if(authority&&!await publishBrowserLoginGeneration(orgId,sessionId,released.memberKey!,released.generation)){
    await query(`UPDATE cloud_browsers SET status='stopped',generation=generation+1,updated_at=now()
      WHERE org_id=$1 AND session_id=$2 AND status='active' AND generation=$3`,[orgId,sessionId,released.generation]);
    return false;
  }
  return true;
}

/** Tab ids are short opaque strings from the browser. Anything else is refused before it reaches SQL. */
const tabId=(value:string):string=>{
  if(!/^[A-Za-z0-9_-]{1,128}$/u.test(value))throw new Error("target id is invalid.");
  return value;
};

/** The tabs a chat owns in the shared browser it is attached to. A retired tab is not one of them. */
export async function cloudBrowserTabs(orgId:string,sessionId:string,personEpoch:number):Promise<string[]>{
  const rows=await query<{target_id:string}>(`SELECT target_id FROM cloud_browser_tabs WHERE org_id=$1 AND session_id=$2 AND person_epoch=$3 AND retired_at IS NULL ORDER BY created_at,target_id`,
    [id(orgId,"org id"),id(sessionId,"session id"),personEpoch]);
  return rows.map(row=>row.target_id);
}

/**
 * Tabs Puffle gave up on and has not yet seen leave the browser. They are
 * recorded so the next check closes them again, and no chat shows, restores or
 * controls one: every reader of a chat's tabs goes through `cloudBrowserTabs`.
 */
export async function retiredCloudBrowserTabs(orgId:string,sessionId:string,personEpoch:number):Promise<string[]>{
  const rows=await query<{target_id:string}>(`SELECT target_id FROM cloud_browser_tabs WHERE org_id=$1 AND session_id=$2 AND person_epoch=$3 AND retired_at IS NOT NULL ORDER BY created_at,target_id`,
    [id(orgId,"org id"),id(sessionId,"session id"),personEpoch]);
  return rows.map(row=>row.target_id);
}

/** Takes tabs away from the chat before their close is attempted, so a close that fails or never finishes cannot leave a frozen tab in use. */
export async function retireCloudBrowserTabs(orgId:string,sessionId:string,personEpoch:number,targetIds:readonly string[]):Promise<void>{
  if(targetIds.length===0)return;
  await query(`UPDATE cloud_browser_tabs SET retired_at=COALESCE(retired_at,now()) WHERE org_id=$1 AND session_id=$2 AND person_epoch=$3 AND target_id=ANY($4::text[])`,
    [id(orgId,"org id"),id(sessionId,"session id"),personEpoch,targetIds.map(tabId)]);
}

export async function recordCloudBrowserTab(orgId:string,sessionId:string,personEpoch:number,targetId:string):Promise<void>{
  await query(`INSERT INTO cloud_browser_tabs (org_id,session_id,person_epoch,target_id) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`,
    [id(orgId,"org id"),id(sessionId,"session id"),personEpoch,tabId(targetId)]);
}

export async function removeCloudBrowserTab(orgId:string,sessionId:string,targetId:string):Promise<void>{
  await query(`DELETE FROM cloud_browser_tabs WHERE org_id=$1 AND session_id=$2 AND target_id=$3`,
    [id(orgId,"org id"),id(sessionId,"session id"),tabId(targetId)]);
}

/** A chat that leaves the browser, or whose browser is gone, owns no tabs. */
export async function clearCloudBrowserTabs(orgId:string,sessionId:string):Promise<void>{
  await query(`DELETE FROM cloud_browser_tabs WHERE org_id=$1 AND session_id=$2`,[id(orgId,"org id"),id(sessionId,"session id")]);
}

export function cloudBrowserResumeUrl(raw:string,homeUrl?:string):string|null{
  let url:URL;
  try{url=new URL(raw);}catch{return null;}
  if(url.protocol!=="https:"&&url.protocol!=="http:")return null;
  if(url.username||url.password)return null;
  const kept=`${url.origin}${url.pathname}`;
  if(homeUrl!==undefined&&kept===cloudBrowserResumeUrl(homeUrl))return null;
  return kept.length>2048?null:kept;
}

/**
 * Saves the page a chat's browser ended a call on. The write lands only on the
 * browser it came from: the row must still be active at the caller's
 * `generation`. A browser that was stopped or replaced since the caller read it
 * has a newer generation or a stopped row, so a late write from a call on the old
 * browser cannot put its page back. `homeUrl` is the browser's start page, which
 * is saved as itself rather than as a page to reopen.
 */
export async function recordCloudBrowserResumeUrl(orgId:string,sessionId:string,raw:string,generation:number,homeUrl?:string):Promise<boolean>{
  return (await query(`UPDATE cloud_browsers SET resume_url=$3,resume_generation=generation,resume_failed_generation=NULL
    WHERE org_id=$1 AND session_id=$2 AND status='active' AND generation=$4 RETURNING org_id`,
    [id(orgId,"org id"),id(sessionId,"session id"),cloudBrowserResumeUrl(raw,homeUrl),generation])).length===1;
}

/**
 * Claims the one automatic reopen of `page` after a freeze recovery. False when an
 * earlier recovery of this chat already reopened the same page, which then froze again.
 */
export async function claimCloudBrowserRecoveryReopen(orgId:string,sessionId:string,page:string):Promise<boolean>{
  return (await query(`UPDATE cloud_browsers SET recovery_reopened_page=$3
    WHERE org_id=$1 AND session_id=$2 AND recovery_reopened_page IS DISTINCT FROM $3 RETURNING org_id`,
    [id(orgId,"org id"),id(sessionId,"session id"),page])).length===1;
}

/**
 * Leaves a notice that the pane restarted one of this chat's tabs, for the next
 * browser tool result to report. It lands only on the browser generation it
 * describes, and a later restart replaces it.
 */
export async function recordCloudBrowserTabRestartNotice(orgId:string,sessionId:string,generation:number,page?:string):Promise<boolean>{
  const notice=JSON.stringify({id:randomUUID(),generation,...(page===undefined?{}:{page})});
  return (await query(`UPDATE cloud_browsers SET tab_restart_notice=$3 WHERE org_id=$1 AND session_id=$2 AND generation=$4 RETURNING org_id`,
    [id(orgId,"org id"),id(sessionId,"session id"),notice,generation])).length===1;
}

/** Clears the notice a delivered result reported. A newer notice written meanwhile stays. */
export async function clearCloudBrowserTabRestartNotice(orgId:string,sessionId:string,noticeId:string):Promise<boolean>{
  return (await query(`UPDATE cloud_browsers SET tab_restart_notice=NULL
    WHERE org_id=$1 AND session_id=$2 AND tab_restart_notice IS NOT NULL AND (tab_restart_notice::jsonb->>'id')=$3 RETURNING org_id`,
    [id(orgId,"org id"),id(sessionId,"session id"),noticeId])).length===1;
}

/**
 * Records the provider browser a browser tool result described. The next call
 * compares it with the browser it runs on, and a different one means the model's
 * earlier tabs are gone. The row outlives its browsers, so this survives a replacement.
 */
export async function recordCloudBrowserAnnounced(orgId:string,sessionId:string,browserId:string):Promise<boolean>{
  return (await query(`UPDATE cloud_browsers SET sealed_announced_browser_id=$3 WHERE org_id=$1 AND session_id=$2 RETURNING org_id`,
    [id(orgId,"org id"),id(sessionId,"session id"),seal(id(browserId,"provider browser id"))])).length===1;
}

/**
 * Forgets the page a chat would reopen. A browser that stopped answering is
 * replaced, and its replacement must not navigate to the page that may have
 * frozen it, so every chat on it forgets its page. A hung tab is closed for one
 * chat, so only that chat's `sessionId` is named. The epoch fences this to that
 * browser: a chat that already moved to a newer one keeps its own page.
 */
export async function clearCloudBrowserResumeUrls(orgId:string,memberKey:string,epoch:number,sessionId?:string):Promise<number>{
  return (await query(`UPDATE cloud_browsers SET resume_url=NULL,resume_failed_generation=NULL
    WHERE org_id=$1 AND member_key=$2 AND person_epoch=$3 AND ($4::text IS NULL OR session_id=$4) AND resume_url IS NOT NULL RETURNING session_id`,
    [id(orgId,"org id"),id(memberKey,"member key"),epoch,sessionId===undefined?null:id(sessionId,"session id")])).length;
}

export async function cloudBrowserResumeUrlFor(orgId:string,sessionId:string,generation?:number):Promise<string|null>{
  const rows=await query<{resume_url:string|null}>(`SELECT resume_url FROM cloud_browsers WHERE org_id=$1 AND session_id=$2
    AND ($3::bigint IS NULL OR resume_generation IS DISTINCT FROM $3)`,
    [id(orgId,"org id"),id(sessionId,"session id"),generation??null]);
  return rows[0]?.resume_url??null;
}

export async function markCloudBrowserResumed(orgId:string,sessionId:string,generation:number,url:string):Promise<boolean>{
  return (await query(`UPDATE cloud_browsers SET resume_generation=$3 WHERE org_id=$1 AND session_id=$2
    AND generation=$3 AND status='active' AND resume_url=$4 RETURNING org_id`,
    [id(orgId,"org id"),id(sessionId,"session id"),generation,url])).length===1;
}

export async function recordCloudBrowserResumeFailure(orgId:string,sessionId:string,generation:number,url:string):Promise<"retry"|"abandoned"|null>{
  const rows=await query<{abandoned:boolean}>(`UPDATE cloud_browsers SET
    resume_url=CASE WHEN resume_failed_generation=$3 THEN NULL ELSE resume_url END,resume_failed_generation=$3
    WHERE org_id=$1 AND session_id=$2 AND generation=$3 AND status='active' AND resume_url=$4
      AND resume_generation IS DISTINCT FROM $3 RETURNING resume_url IS NULL AS abandoned`,
    [id(orgId,"org id"),id(sessionId,"session id"),generation,url]);
  return rows[0]===undefined?null:rows[0].abandoned?"abandoned":"retry";
}

export type CloudBrowserRecordingStatus="pending"|"ready"|"unavailable";
export interface CloudBrowserRecording{
  orgId:string;sessionId:string;generation:number;browserId:string;
  status:CloudBrowserRecordingStatus;startedAt:Date;checkedAt:Date|null;
  createdAt:Date;updatedAt:Date;
}
type RecordingRow={org_id:string;session_id:string;generation:string|number;sealed_browser_id:string;
  status:CloudBrowserRecordingStatus;started_at:Date;checked_at:Date|null;created_at:Date;updated_at:Date};
const recording=(row:RecordingRow):CloudBrowserRecording=>({orgId:row.org_id,sessionId:row.session_id,
  generation:Number(row.generation),browserId:open(row.sealed_browser_id),
  status:row.status,startedAt:row.started_at,checkedAt:row.checked_at,createdAt:row.created_at,updatedAt:row.updated_at});

/**
 * Notes that a stopped provider browser left a recording to fetch. Written once
 * under the generation the browser ran at, before the next provision reuses
 * the live row, so a later stop of the same generation is a no-op.
 */
export async function trackCloudBrowserRecording(input:{
  orgId:string;sessionId:string;generation:number;browserId:string;startedAt:Date;
}):Promise<void>{
  await query(`INSERT INTO cloud_browser_recordings (org_id,session_id,generation,sealed_browser_id,started_at)
    VALUES ($1,$2,$3,$4,$5) ON CONFLICT (org_id,session_id,generation) DO NOTHING`,
    [id(input.orgId,"org id"),id(input.sessionId,"session id"),input.generation,
     seal(id(input.browserId,"provider browser id")),input.startedAt]);
}

export async function latestCloudBrowserRecording(orgId:string,sessionId:string):Promise<CloudBrowserRecording|null>{
  const row=(await query<RecordingRow>(`SELECT * FROM cloud_browser_recordings
    WHERE org_id=$1 AND session_id=$2 ORDER BY generation DESC LIMIT 1`,
    [id(orgId,"org id"),id(sessionId,"session id")]))[0];
  return row?recording(row):null;
}

/** A terminal read settles the row; 'pending' rows only ever move forward. */
export async function finishCloudBrowserRecording(orgId:string,sessionId:string,generation:number,status:"ready"|"unavailable"):Promise<boolean>{
  return (await query(`UPDATE cloud_browser_recordings SET status=$4,checked_at=now(),updated_at=now()
    WHERE org_id=$1 AND session_id=$2 AND generation=$3 AND status='pending' RETURNING org_id`,
    [id(orgId,"org id"),id(sessionId,"session id"),generation,status])).length===1;
}

/** How far into the provider video a flagged moment lands, as the model named it. */
export interface CloudBrowserMark{offsetSeconds:number;label:string;}

/** Writes a flag on the running generation's recording; a mark after the stop never lands on this browser's video. */
export async function recordCloudBrowserMark(input:{
  orgId:string;sessionId:string;generation:number;offsetSeconds:number;label:string;
}):Promise<void>{
  await query(`INSERT INTO cloud_browser_marks (org_id,session_id,generation,offset_seconds,label)
    VALUES ($1,$2,$3,$4,$5)`,
    [id(input.orgId,"org id"),id(input.sessionId,"session id"),input.generation,
     input.offsetSeconds,input.label.slice(0,255)]);
}

export async function cloudBrowserMarks(orgId:string,sessionId:string,generation:number):Promise<CloudBrowserMark[]>{
  const rows=await query<{offset_seconds:string|number;label:string}>(`SELECT offset_seconds,label
    FROM cloud_browser_marks WHERE org_id=$1 AND session_id=$2 AND generation=$3 ORDER BY created_at`,
    [id(orgId,"org id"),id(sessionId,"session id"),generation]);
  return rows.map(row=>({offsetSeconds:Number(row.offset_seconds),label:row.label}));
}
