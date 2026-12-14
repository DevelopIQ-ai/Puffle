import {query} from "./db";

function id(value:string,name:string):string{
  if(!value||value.length>256||/[\u0000-\u001f]/u.test(value))throw new Error(`${name} is invalid.`);
  return value;
}

/** Durable replay fence for browser operations in a verified session. */
export async function claimBrowserOperation(orgId:string,sessionId:string,operationId:string):Promise<{claimed:boolean;createdAt:Date|null}>{
  const rows=await query<{created_at:Date}>(`INSERT INTO browser_operations (org_id,session_id,operation_id)
    VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING created_at`,[
      id(orgId,"org id"),id(sessionId,"session id"),id(operationId,"operation id")
    ]);
  return rows[0]?{claimed:true,createdAt:rows[0].created_at}:{claimed:false,createdAt:null};
}
