import type {Job,Packet} from '../core/types'

export type SubmitRequest={
 attemptId:string
 job:Job
 packet:Packet
 idempotencyKey:string
}

export type SubmitResult=
 | {ok:true;receipt:string;confirmedAt:string}
 | {ok:false;kind:'transient'|'permanent'|'uncertain'|'unsupported';reason:string}

export type Connector={
 id:string
 supports:(job:Job)=>boolean
 submit:(req:SubmitRequest,options:{dryRun:boolean;timeoutMs:number})=>Promise<SubmitResult>
}

export function isFixtureJob(job:Job):boolean{
 const src=(job.source||'').toLowerCase()
 return src==='fixture'||src==='mock'
}

export const fixtureConnector:Connector={
 id:'fixture-dry-run',
 supports(job:Job):boolean{
  return isFixtureJob(job)
 },
 async submit(req:SubmitRequest,options:{dryRun:boolean;timeoutMs:number}):Promise<SubmitResult>{
  if(!isFixtureJob(req.job)){
   return {
    ok:false,
    kind:'unsupported',
    reason:'Live external submissions are not supported by the fixture connector; use the prepared packet and form handoff.',
   }
  }
  if(!options.dryRun){
   return {
    ok:false,
    kind:'unsupported',
    reason:'Live submission is disabled in synthetic mode; prepared packet is ready for manual handoff.',
   }
  }
  const suffix=req.idempotencyKey.replace(/[^a-zA-Z0-9_-]/g,'').slice(-16)||req.attemptId.slice(-12)
  return {
   ok:true,
   receipt:`dry-run-${suffix}`,
   confirmedAt:new Date().toISOString(),
  }
 },
}
