import {randomUUID} from 'node:crypto'
import {get,list,put,settings,type DB} from '../core/store'
import type {Alert,Application,Attention,Job,Packet} from '../core/types'
import {fixtureConnector,type Connector,type SubmitResult} from './connector'
import {
 createAuthUrl,
 createOAuthGmailClient,
 disconnectGmail,
 gmailConfig,
 gmailStatus,
 handleCallback,
 recordGmailSyncResult,
 sanitizeLabel,
 type GmailClient,
 type GmailStatus,
} from './gmail'
import {
 ackLeadHashes,
 applyMatchedAlert,
 applyStatusOrOutcome,
 asAlertEvent,
 createAttention,
 deleteAttention,
 OUTCOME_SET,
 processAlerts,
 readPendingMatch,
 recordAppIdentifiers,
} from './matcher'
import {delMeta,ensureWorkerSchema,getMeta,setMeta,withImmediateTx} from './schema'

export {
 createAuthUrl,
 handleCallback,
 gmailStatus,
 gmailConfig,
 fixtureConnector,
 type Connector,
 type GmailClient,
 type GmailStatus,
 type SubmitResult,
}

export type WorkerHooks={
 scan:(alerts:Alert[])=>Promise<Job[]>
 draft:(job:Job)=>Promise<Packet>
 eligible:(job:Job)=>Promise<boolean>
 alerts:(alerts:Alert[])=>Promise<void>
}

export type WorkerOptions={
 now?:()=>Date
 connector?:Connector
 timeoutMs?:number
 maxAttempts?:number
 leaseMs?:number
 ownerId?:string
 gmailClient?:GmailClient
 env?:NodeJS.ProcessEnv
 alerts?:Alert[]
 profileAnswers?:Record<string,string>
}

export type WorkerState={
 applications:Application[]
 attention:Attention[]
 nextScan:string
 scanning:boolean
 lastScan?:string
 gmail:GmailStatus
}

export type TickResult={
 paused:boolean
 scanned:boolean
 syncedAlerts:number
 leadAlertsForwarded:number
 discoveredJobs:number
 enqueuedJobs:number
 attempted:number
 succeeded:number
 handoffs:number
 uncertain:number
 retried:number
 recovered:number
 skippedQuota:number
 skippedIneligible:number
 skippedAnswers:number
 skippedDrafts:number
}

type AttemptRow={
 id:string
 job_id:string
 idempotency_key:string
 status:string
 attempt_no:number
 lease_owner:string
 lease_expires_at:string
 send_started_at:string|null
 next_retry_at:string|null
 receipt:string|null
 error:string|null
 created_at:string
 updated_at:string
}

const DEFAULT_TIMEOUT_MS=15_000
const DEFAULT_MAX_ATTEMPTS=3
const DEFAULT_LEASE_MS=60_000
const BASE_BACKOFF_MS=30_000
const MAX_BACKOFF_MS=3_600_000
const LOCKED_APP_STATUSES=new Set(['submitting','uncertain','applied','received','viewed','assessment','interview'])
const RETRYABLE_APP_STATUSES=new Set(['queued','prepared'])
const DEFAULT_RETRY_SCAN_MS=60_000

function isoNow(opts?:{now?:string|(()=>Date)}):string{
 if(!opts?.now) return new Date().toISOString()
 return typeof opts.now==='string'?opts.now:opts.now().toISOString()
}

function nowDate(opts?:{now?:()=>Date}):Date{
 return opts?.now?opts.now():new Date()
}

function utcDayRange(now:Date):{startIso:string;endIso:string}{
 const start=new Date(Date.UTC(now.getUTCFullYear(),now.getUTCMonth(),now.getUTCDate(),0,0,0,0))
 const end=new Date(start.getTime()+86_400_000)
 return {startIso:start.toISOString(),endIso:end.toISOString()}
}

function countDailyUsed(db:DB,now:Date):number{
 const {startIso,endIso}=utcDayRange(now)
 const row=db.prepare(`
  SELECT COUNT(DISTINCT job_id) AS cnt
  FROM worker_attempts
  WHERE COALESCE(send_started_at, created_at) >= ? AND COALESCE(send_started_at, created_at) < ?
   AND (
    status IN ('succeeded','uncertain')
    OR (status = 'claimed' AND send_started_at IS NOT NULL)
   )
 `).get(startIso,endIso)
 return row?Number(row.cnt):0
}

function isBlockedCompany(job:Job,blocked:string[]|undefined):boolean{
 if(!blocked||blocked.length===0) return false
 const company=(job.company||'').toLowerCase()
 return blocked.some(b=>{
  const norm=b.trim().toLowerCase()
  return norm.length>0&&company.includes(norm)
 })
}

function missingRequiredAnswers(job:Job,packet:Packet|undefined,profileAnswers?:Record<string,string>):string[]{
 const questions=(job.questions||[]).map(q=>q.trim()).filter(Boolean)
 if(questions.length===0) return []
 const combined={...(profileAnswers||{}),...(packet?.answers||{})}
 const missing:string[]=[]
 for(const q of questions){
  const direct=combined[q]
  const ciKey=Object.keys(combined).find(k=>k.trim().toLowerCase()===q.toLowerCase())
  const val=direct??(ciKey?combined[ciKey]:undefined)
  if(typeof val!=='string'||!val.trim()) missing.push(q)
 }
 return missing
}

function sanitizeErrorMessage(err:unknown):string{
 const raw=err instanceof Error?err.message:String(err)
 return raw.replace(/\s+/g,' ').trim().slice(0,200)||'Unknown worker error'
}

function maxAttemptNo(db:DB,jobId:string):number{
 const row=db.prepare('SELECT COALESCE(MAX(attempt_no),0) AS mx FROM worker_attempts WHERE job_id=?').get(jobId)
 return row?Number(row.mx):0
}

export function enqueue(db:DB,job:Job,packet:Packet,opts?:{now?:string}):Application{
 ensureWorkerSchema(db)
 const nowIso=isoNow(opts)
 return withImmediateTx(db,()=>{
  const existing=get<Application|null>(db,'applications',job.id,null)
  if(existing){
   if(existing.outcome&&OUTCOME_SET.has(existing.outcome)){
    return existing
   }
   if(LOCKED_APP_STATUSES.has(existing.status)){
    return existing
   }
   const activeAttempt=db.prepare(
    `SELECT status FROM worker_attempts WHERE job_id=? AND status IN ('claimed','succeeded','uncertain') LIMIT 1`,
   ).get(job.id)
   if(activeAttempt) return existing
   const latest=db.prepare(
    `SELECT status,attempt_no FROM worker_attempts WHERE job_id=? ORDER BY attempt_no DESC LIMIT 1`,
   ).get(job.id) as {status:string;attempt_no:number}|undefined
   if(latest&&(latest.status==='failed_permanent'||latest.status==='unsupported')){
    // Explicit requeue advances retry watermark so claimNextAttempt never sticks in 'queued'.
    setMeta(db,`requeue_after:${job.id}`,String(latest.attempt_no))
   }
   const updated:Application={
    ...existing,
    job,
    packet,
    status:'queued',
    updated:nowIso,
    events:[...existing.events,{at:nowIso,text:'Re-enqueued with updated packet'}],
   }
   put(db,'applications',job.id,updated)
   delMeta(db,`redraft:${job.id}`)
   recordAppIdentifiers(db,updated)
   return updated
  }
  const app:Application={
   id:job.id,
   job,
   status:'queued',
   updated:nowIso,
   packet,
   events:[{at:nowIso,text:'Enqueued for application'}],
  }
  put(db,'applications',job.id,app)
  recordAppIdentifiers(db,app,undefined,undefined,nowIso)
  return app
 })
}

export function manual(db:DB,job:Job,status:string,date:string,opts?:{now?:string}):Application{
 ensureWorkerSchema(db)
 const eventDate=date&&!Number.isNaN(new Date(date).getTime())?new Date(date).toISOString():isoNow(opts)
 const normalized=status.trim().toLowerCase()
 return withImmediateTx(db,()=>{
  const existing=get<Application|null>(db,'applications',job.id,null)
  if(existing){
   applyStatusOrOutcome(existing,normalized,eventDate,`Manual entry: ${normalized}`)
   put(db,'applications',existing.id,existing)
   recordAppIdentifiers(db,existing)
   return existing
  }
  const isOutcome=OUTCOME_SET.has(normalized)
  const app:Application={
   id:job.id,
   job,
   status:isOutcome?'applied':normalized,
   ...(isOutcome?{outcome:normalized}:{}),
   updated:eventDate,
   events:[{at:eventDate,text:`Manual entry: ${normalized}`}],
  }
  put(db,'applications',app.id,app)
  recordAppIdentifiers(db,app,undefined,undefined,eventDate)
  return app
 })
}

function queueForRetry(
 db:DB,
 app:Application,
 nowIso:string,
 note:string,
 previousStatus:string,
 redraftAlways=false,
):void{
 applyStatusOrOutcome(app,'queued',nowIso,note)
 put(db,'applications',app.id,app)
 if(redraftAlways||previousStatus==='needs_answers'){
  setMeta(db,`redraft:${app.id}`,'1')
  const stale=db.prepare(
   `SELECT attention_id FROM worker_attention_meta WHERE kind='needs_answers' AND app_id=?`,
  ).all(app.id)
  for(const row of stale){
   deleteAttention(db,String(row.attention_id))
  }
 }
}

export function correct(db:DB,id:string,status:string,opts?:{now?:string}):Application{
 ensureWorkerSchema(db)
 const nowIso=isoNow(opts)
 const normalized=status.trim().toLowerCase()
 return withImmediateTx(db,()=>{
  const app=get<Application|null>(db,'applications',id,null)
  if(!app) throw new Error(`Application not found: ${id}`)
  const previousStatus=app.status
  if(normalized==='queued'){
   queueForRetry(db,app,nowIso,`Manual correction: ${normalized}`,previousStatus)
   db.prepare(`
    UPDATE worker_attempts
    SET status='failed_transient', next_retry_at=?, updated_at=?
    WHERE job_id=? AND status='uncertain'
   `).run(nowIso,nowIso,app.job.id)
   const mx=maxAttemptNo(db,app.job.id)
   if(mx>0) setMeta(db,`requeue_after:${app.job.id}`,String(mx))
  }else{
   applyStatusOrOutcome(app,normalized,nowIso,`Manual correction: ${normalized}`)
   put(db,'applications',app.id,app)
   if(normalized==='applied'){
    db.prepare(`
     UPDATE worker_attempts
     SET status='succeeded', receipt=COALESCE(receipt,'manual-confirmed'), updated_at=?
     WHERE job_id=? AND status='uncertain'
    `).run(nowIso,app.job.id)
   }else if(normalized==='failed'){
    db.prepare(`
     UPDATE worker_attempts
     SET status='failed_permanent', updated_at=?
     WHERE job_id=? AND status='uncertain'
    `).run(nowIso,app.job.id)
   }
  }
  return app
 })
}

export function resolve(
 db:DB,
 id:string,
 value?:string,
 opts?:{now?:string},
):{attention:Attention;application?:Application}{
 ensureWorkerSchema(db)
 const nowIso=isoNow(opts)
 return withImmediateTx(db,()=>{
  const att=get<Attention|null>(db,'attention',id,null)
  if(!att) throw new Error(`Attention item not found: ${id}`)
  const meta=db.prepare('SELECT kind,app_id,candidate_ids,proposed_value FROM worker_attention_meta WHERE attention_id=?').get(id)
  const kind=meta?String(meta.kind):att.action
  const appId=meta?.app_id?String(meta.app_id):att.applicationId
  const proposed=meta?.proposed_value?String(meta.proposed_value):undefined
  let candidates:string[]=[]
  if(meta?.candidate_ids){
   try{candidates=JSON.parse(String(meta.candidate_ids))}catch{candidates=[]}
  }

  let updatedApp:Application|undefined
  const choice=(value||'').trim()

  if(kind==='reconcile_submission'&&appId){
   const app=get<Application|null>(db,'applications',appId,null)
   if(app){
    if(choice==='confirm_submitted'){
     db.prepare(`
      UPDATE worker_attempts
      SET status='succeeded', receipt=COALESCE(receipt,'manual-confirmed'), updated_at=?
      WHERE job_id=? AND status='uncertain'
     `).run(nowIso,app.job.id)
     app.status='applied'
     app.receipt=app.receipt||'manual-confirmed'
     app.updated=nowIso
     app.events=[...app.events,{at:nowIso,text:'Uncertain submission confirmed as submitted'}]
     put(db,'applications',app.id,app)
     updatedApp=app
    }else if(choice==='retry_safe'){
     db.prepare(`
      UPDATE worker_attempts
      SET status='failed_transient', next_retry_at=?, updated_at=?
      WHERE job_id=? AND status='uncertain'
     `).run(nowIso,nowIso,app.job.id)
     const mx=maxAttemptNo(db,app.job.id)
     if(mx>0) setMeta(db,`requeue_after:${app.job.id}`,String(mx))
     app.status='queued'
     app.updated=nowIso
     app.events=[...app.events,{at:nowIso,text:'Uncertain submission cleared for safe retry'}]
     put(db,'applications',app.id,app)
     updatedApp=app
    }else if(choice==='mark_failed'){
     db.prepare(`
      UPDATE worker_attempts
      SET status='failed_permanent', updated_at=?
      WHERE job_id=? AND status='uncertain'
     `).run(nowIso,app.job.id)
     app.status='failed'
     app.updated=nowIso
     app.events=[...app.events,{at:nowIso,text:'Uncertain submission marked as failed'}]
     put(db,'applications',app.id,app)
     updatedApp=app
    }else{
     throw new Error(`Invalid resolution choice for reconcile_submission: ${choice}`)
    }
   }
  }else if(kind==='manual_handoff'&&appId){
   const app=get<Application|null>(db,'applications',appId,null)
   if(app&&choice==='mark_applied'){
    app.status='applied'
    app.receipt=app.receipt||'manual-handoff'
    app.updated=nowIso
    app.events=[...app.events,{at:nowIso,text:'Marked applied after manual form handoff'}]
    put(db,'applications',app.id,app)
    updatedApp=app
   }
  }else if(kind==='resolve_conflict'&&appId){
   const app=get<Application|null>(db,'applications',appId,null)
   if(!app) throw new Error(`Application not found: ${appId}`)
   if(!choice||!OUTCOME_SET.has(choice.toLowerCase())){
    throw new Error(`Invalid outcome choice: ${choice}`)
   }
   applyStatusOrOutcome(app,choice,nowIso,`Conflict resolved as ${choice.toLowerCase()}`)
   put(db,'applications',app.id,app)
   updatedApp=app
  }else if(kind==='review_match'){
   if(choice&&choice!=='ignore'&&choice!=='dismiss'){
    if(candidates.length>0&&!candidates.includes(choice)){
     throw new Error(`Selected application ${choice} is not a valid match candidate`)
    }
    const app=get<Application|null>(db,'applications',choice,null)
    if(!app) throw new Error(`Application not found: ${choice}`)
    const pending=readPendingMatch(db,id)
    const matched=pending??{
     source:'email' as const,
     event:asAlertEvent(proposed),
     date:nowIso,
     due:att.due,
     emailUrl:att.url,
    }
    updatedApp=applyMatchedAlert(db,app,matched,nowIso).app
   }
  }else if(kind==='needs_answers'&&appId&&choice==='retry'){
   const app=get<Application|null>(db,'applications',appId,null)
   if(app){
    queueForRetry(db,app,nowIso,'Re-queued after answers update',app.status,true)
    updatedApp=app
   }
  }

  deleteAttention(db,id)
  return {attention:att,...(updatedApp?{application:updatedApp}:{})}
 })
}

type SyncOptions={
 client?:GmailClient
 alerts?:Alert[]
 now?:string|(()=>Date)
 env?:NodeJS.ProcessEnv
 fetchImpl?:typeof fetch
 onLeads?:(leads:Alert[])=>Promise<void>|void
 respectPause?:boolean
}

type SyncInternalResult={
 alerts:Alert[]
 leads:Alert[]
 ok:boolean
 paused?:boolean
 error?:string
}

async function syncInternal(
 db:DB,
 opts:SyncOptions|undefined,
 mode:'sync'|'leads',
):Promise<SyncInternalResult>{
 ensureWorkerSchema(db)
 const s=settings(db)
 const env=opts?.env??process.env
 const nowFn=typeof opts?.now==='function'?opts.now:(()=>opts?.now?new Date(opts.now as string):new Date())
 const now=nowFn()
 const nowIso=now.toISOString()
 const intervalMs=Math.max(5,s.intervalMinutes||60)*60_000
 const nextSync=new Date(now.getTime()+intervalMs).toISOString()

 try{
  let incoming:Alert[]=[]
  if(opts?.alerts){
   incoming=opts.alerts
  }else if(opts?.client){
   const st=gmailStatus(db,env)
   incoming=await opts.client.fetchAlerts({
    label:st.label,
    lookbackDays:st.lookbackDays,
    since:st.lastSync,
   })
  }else{
   const oauthClient=createOAuthGmailClient(db,{fetchImpl:opts?.fetchImpl,now:nowFn,env})
   if(!oauthClient){
    return {alerts:[],leads:[],ok:true}
   }
   const st=gmailStatus(db,env)
   incoming=await oauthClient.fetchAlerts({
    label:st.label,
    lookbackDays:st.lookbackDays,
    since:st.lastSync,
   })
  }

  // Defer job-lead dedup hashes when a callback imports them or when sync() has no lead consumer.
  const deferLeads=mode==='sync'||Boolean(opts?.onLeads)
  if(opts?.respectPause&&settings(db).paused){
   return {alerts:[],leads:[],ok:false,paused:true}
  }

  const processed=processAlerts(db,incoming,nowIso,{deferLeads})

  if(mode==='leads'&&opts?.onLeads){
   if(processed.leadEntries.length>0){
    if(opts.respectPause&&settings(db).paused){
     return {alerts:processed.processedAlerts,leads:[],ok:false,paused:true}
    }
    await opts.onLeads(processed.leadAlerts)
    ackLeadHashes(db,processed.leadEntries,nowIso)
   }
   recordGmailSyncResult(db,{lastSync:nowIso,nextSync,lastError:undefined})
   return {alerts:processed.processedAlerts,leads:processed.leadAlerts,ok:true}
  }

  if(mode==='sync'&&processed.leadEntries.length>0){
   // Do not advance cursor or ack hashes when sync() cannot deliver job-alert leads.
   return {alerts:processed.processedAlerts,leads:[],ok:true}
  }

  recordGmailSyncResult(db,{lastSync:nowIso,nextSync,lastError:undefined})
  return {alerts:processed.processedAlerts,leads:processed.leadAlerts,ok:true}
 }catch(error){
  const safeError=sanitizeErrorMessage(error)
  recordGmailSyncResult(db,{nextSync,lastError:safeError})
  return {alerts:[],leads:[],ok:false,error:safeError}
 }
}

export async function sync(
 db:DB,
 opts?:SyncOptions,
):Promise<Alert[]>{
 const res=await syncInternal(db,opts,'sync')
 return res.alerts
}

export async function syncLeads(
 db:DB,
 opts?:SyncOptions,
):Promise<Alert[]>{
 const res=await syncInternal(db,opts,'leads')
 if(!res.ok){
  if(res.paused) return []
  throw new Error(res.error||'Gmail sync failed')
 }
 return res.leads
}

export function disconnect(db:DB,env:NodeJS.ProcessEnv=process.env):GmailStatus{
 return disconnectGmail(db,env)
}

export function state(db:DB,opts?:{env?:NodeJS.ProcessEnv}):WorkerState{
 ensureWorkerSchema(db)
 const nowIso=new Date().toISOString()
 const applications=list<Application>(db,'applications')
 const attention=list<Attention>(db,'attention')
 const nextScan=getMeta(db,'next_scan')||nowIso
 const lastScan=getMeta(db,'last_scan')
 const scanning=getMeta(db,'scanning')==='1'
 const gmail=gmailStatus(db,opts?.env)
 return {
  applications,
  attention,
  nextScan,
  scanning,
  ...(lastScan?{lastScan}:{}),
  gmail,
 }
}

function recoverStaleLeases(db:DB,nowIso:string):number{
 return withImmediateTx(db,()=>{
  let recovered=0

  // 1. Recover expired scan lock
  const scanFlag=getMeta(db,'scanning')
  const scanLeaseExp=getMeta(db,'scan_lease_expires_at')
  if(scanFlag==='1'&&scanLeaseExp&&scanLeaseExp<nowIso){
   setMeta(db,'scanning','0')
   delMeta(db,'scan_owner')
   delMeta(db,'scan_lease_expires_at')
   recovered++
  }

  // 1b. Recover expired Gmail sync lock (independent from discovery scan lease)
  const gmailFlag=getMeta(db,'gmail_syncing')
  const gmailLeaseExp=getMeta(db,'gmail_sync_lease_expires_at')
  if(gmailFlag==='1'&&gmailLeaseExp&&gmailLeaseExp<nowIso){
   setMeta(db,'gmail_syncing','0')
   delMeta(db,'gmail_sync_owner')
   delMeta(db,'gmail_sync_lease_expires_at')
   recovered++
  }

  // 2. Recover expired submission attempt leases
  const stale=db.prepare(`
   SELECT * FROM worker_attempts
   WHERE status='claimed' AND lease_expires_at < ?
  `).all(nowIso) as unknown as AttemptRow[]

  for(const row of stale){
   const app=get<Application|null>(db,'applications',row.job_id,null)
   if(row.send_started_at){
    // Crashed after send started: outcome unknown -> NEVER blind retry!
    const upd=db.prepare(`UPDATE worker_attempts SET status='uncertain', error='Worker lease expired after send started', updated_at=? WHERE id=? AND status='claimed' AND lease_expires_at < ?`)
     .run(nowIso,row.id,nowIso)
    if(Number(upd.changes)!==1) continue
    if(app){
     app.status='uncertain'
     app.updated=nowIso
     app.events=[...app.events,{at:nowIso,text:'Worker restarted mid-submission; marked uncertain for reconciliation'}]
     put(db,'applications',app.id,app)
     createAttention(db,{
      kind:'reconcile_submission',
      dedupKey:`uncertain:${row.job_id}`,
      title:`Uncertain submission · ${app.job.company}`,
      detail:`Worker restarted after starting submission for ${app.job.title}. Verify whether it was received before retrying.`,
      action:'reconcile_submission',
      applicationId:app.id,
      url:app.job.url,
      options:['confirm_submitted','retry_safe','mark_failed'],
      now:nowIso,
     })
    }
   }else{
    // Crashed before send started -> safe to release immediately
    const upd=db.prepare(`UPDATE worker_attempts SET status='failed_transient', next_retry_at=?, error='Worker lease expired before send', updated_at=? WHERE id=? AND status='claimed' AND lease_expires_at < ? AND send_started_at IS NULL`)
     .run(nowIso,nowIso,row.id,nowIso)
    if(Number(upd.changes)!==1) continue
    if(app&&app.status==='submitting'){
     app.status='queued'
     app.updated=nowIso
     app.events=[...app.events,{at:nowIso,text:'Recovered interrupted attempt before send; re-queued'}]
     put(db,'applications',app.id,app)
    }
   }
   recovered++
  }
  return recovered
 })
}

function tryAcquireGmailSyncLease(db:DB,ownerId:string,nowIso:string,leaseMs:number,forceDue:boolean,env:NodeJS.ProcessEnv):boolean{
 return withImmediateTx(db,()=>{
  const s=settings(db)
  if(s.paused) return false
  const gStatus=gmailStatus(db,env)
  const due=forceDue||(gStatus.connected&&(!gStatus.nextSync||gStatus.nextSync<=nowIso))
  if(!due) return false
  const syncing=getMeta(db,'gmail_syncing')==='1'
  const exp=getMeta(db,'gmail_sync_lease_expires_at')
  if(syncing&&(!exp||exp>=nowIso)) return false
  setMeta(db,'gmail_syncing','1')
  setMeta(db,'gmail_sync_owner',ownerId)
  setMeta(db,'gmail_sync_lease_expires_at',new Date(new Date(nowIso).getTime()+leaseMs).toISOString())
  return true
 })
}

function releaseGmailSyncLease(db:DB,ownerId:string):void{
 withImmediateTx(db,()=>{
  if(getMeta(db,'gmail_sync_owner')!==ownerId) return
  setMeta(db,'gmail_syncing','0')
  delMeta(db,'gmail_sync_owner')
  delMeta(db,'gmail_sync_lease_expires_at')
 })
}

function tryAcquireScanLease(db:DB,ownerId:string,nowIso:string,leaseMs:number):boolean{
 return withImmediateTx(db,()=>{
  const s=settings(db)
  if(s.paused) return false
  const nextScan=getMeta(db,'next_scan')
  if(nextScan&&nextScan>nowIso) return false
  const scanning=getMeta(db,'scanning')==='1'
  const exp=getMeta(db,'scan_lease_expires_at')
  if(scanning&&(!exp||exp>=nowIso)) return false
  setMeta(db,'scanning','1')
  setMeta(db,'scan_owner',ownerId)
  setMeta(db,'scan_lease_expires_at',new Date(new Date(nowIso).getTime()+leaseMs).toISOString())
  return true
 })
}

function releaseScanLease(db:DB,ownerId:string,nextScanIso:string,lastScanIso?:string):void{
 withImmediateTx(db,()=>{
  if(getMeta(db,'scan_owner')!==ownerId) return
  setMeta(db,'scanning','0')
  delMeta(db,'scan_owner')
  delMeta(db,'scan_lease_expires_at')
  setMeta(db,'next_scan',nextScanIso)
  if(lastScanIso) setMeta(db,'last_scan',lastScanIso)
 })
}

function claimNextAttempt(
 db:DB,
 ownerId:string,
 now:Date,
 leaseMs:number,
 maxAttempts:number,
 connector:Connector,
):{attempt:AttemptRow;app:Application}|{skippedQuota:true}|null{
 const nowIso=now.toISOString()
 const leaseExpIso=new Date(now.getTime()+leaseMs).toISOString()
 return withImmediateTx(db,()=>{
  const s=settings(db)
  if(s.paused) return null

  const apps=list<Application>(db,'applications')
   .filter(a=>RETRYABLE_APP_STATUSES.has(a.status)&&a.packet&&!(a.outcome&&OUTCOME_SET.has(a.outcome)))
   .sort((a,b)=>a.updated.localeCompare(b.updated))

  if(apps.length===0) return null

  const dailyUsed=countDailyUsed(db,now)
  const cap=Math.max(0,Math.floor(s.dailyCap??0))
  let sawQuotaBlocked=false

  for(const app of apps){
   const active=db.prepare(`
    SELECT id FROM worker_attempts
    WHERE job_id=? AND status IN ('claimed','succeeded','uncertain')
    LIMIT 1
   `).get(app.job.id)
   if(active) continue

   const latest=db.prepare(`
    SELECT * FROM worker_attempts
    WHERE job_id=?
    ORDER BY attempt_no DESC
    LIMIT 1
   `).get(app.job.id) as unknown as AttemptRow|undefined

   const requeueAfter=Number(getMeta(db,`requeue_after:${app.job.id}`)||'0')
   if(latest&&latest.attempt_no>requeueAfter){
    if(latest.status==='failed_permanent'||latest.status==='unsupported') continue
    if(latest.status==='failed_transient'){
     if(latest.attempt_no-requeueAfter>=maxAttempts) continue
     if(latest.next_retry_at&&latest.next_retry_at>nowIso) continue
    }
   }

   // Unsupported jobs only produce a manual handoff packet (no send), so don't block them on dailyCap=0/quota full.
   if(connector.supports(app.job)&&dailyUsed>=cap){
    sawQuotaBlocked=true
    continue
   }

   const nextAttemptNo=latest?latest.attempt_no+1:1
   const attemptId=`attm-${randomUUID().slice(0,12)}`
   const idempotencyKey=`apply:${app.job.id}:a${nextAttemptNo}`

   try{
    db.prepare(`
     INSERT INTO worker_attempts(
      id,job_id,idempotency_key,status,attempt_no,lease_owner,lease_expires_at,
      send_started_at,next_retry_at,receipt,error,created_at,updated_at
     ) VALUES(?,?,?,'claimed',?,?,?,NULL,NULL,NULL,NULL,?,?)
    `).run(attemptId,app.job.id,idempotencyKey,nextAttemptNo,ownerId,leaseExpIso,nowIso,nowIso)
   }catch{
    // Another worker raced and hit UNIQUE index on job_id — skip safely.
    continue
   }

   const updatedApp:Application={
    ...app,
    status:'submitting',
    updated:nowIso,
   }
   put(db,'applications',app.id,updatedApp)

   const attempt=db.prepare('SELECT * FROM worker_attempts WHERE id=?').get(attemptId) as unknown as AttemptRow
   return {attempt,app:updatedApp}
  }
  return sawQuotaBlocked?{skippedQuota:true}:null
 })
}

function releaseClaimWithoutSend(db:DB,attemptId:string,ownerId:string,appId:string,newStatus:string,note:string,nowIso:string):boolean{
 return withImmediateTx(db,()=>{
  const del=db.prepare(`DELETE FROM worker_attempts WHERE id=? AND status='claimed' AND lease_owner=? AND send_started_at IS NULL`)
   .run(attemptId,ownerId)
  if(Number(del.changes)!==1) return false
  const app=get<Application|null>(db,'applications',appId,null)
  if(app&&app.status==='submitting'){
   app.status=newStatus
   app.updated=nowIso
   app.events=[...app.events,{at:nowIso,text:note}]
   put(db,'applications',app.id,app)
  }
  return true
 })
}

function markSendStartedAtomic(db:DB,attemptId:string,ownerId:string,now:Date,leaseMs:number):boolean{
 const nowIso=now.toISOString()
 const leaseExpIso=new Date(now.getTime()+leaseMs).toISOString()
 return withImmediateTx(db,()=>{
  const s=settings(db)
  if(s.paused) return false
  const dailyUsed=countDailyUsed(db,now)
  const cap=Math.max(0,Math.floor(s.dailyCap??0))
  if(dailyUsed>=cap) return false
  const upd=db.prepare(`
   UPDATE worker_attempts
   SET send_started_at=?, lease_expires_at=?, updated_at=?
   WHERE id=? AND status='claimed' AND lease_owner=? AND send_started_at IS NULL AND lease_expires_at >= ?
  `).run(nowIso,leaseExpIso,nowIso,attemptId,ownerId,nowIso)
  return Number(upd.changes)===1
 })
}

async function submitWithTimeout(
 connector:Connector,
 req:{attemptId:string;job:Job;packet:Packet;idempotencyKey:string},
 options:{dryRun:boolean;timeoutMs:number},
):Promise<SubmitResult>{
 let timer:ReturnType<typeof setTimeout>|undefined
 try{
  const timeoutPromise=new Promise<SubmitResult>(resolve=>{
   timer=setTimeout(()=>{
    resolve({ok:false,kind:'uncertain',reason:`Submission timed out after ${options.timeoutMs}ms`})
   },options.timeoutMs)
  })
  return await Promise.race([
   connector.submit(req,options),
   timeoutPromise,
  ])
 }catch(error){
  return {ok:false,kind:'uncertain',reason:sanitizeErrorMessage(error)}
 }finally{
  if(timer) clearTimeout(timer)
 }
}

function finalizeAttempt(
 db:DB,
 attempt:AttemptRow,
 ownerId:string,
 appId:string,
 result:SubmitResult,
 nowIso:string,
 maxAttempts:number,
):'succeeded'|'handoff'|'uncertain'|'retried'|'failed'|'fenced'{
 return withImmediateTx(db,()=>{
  // Fence by status='claimed' AND lease_owner so a stale worker can never overwrite
  // a recovered uncertain attempt, a reconciled attempt, or a newer attempt.
  if(result.ok){
   const upd=db.prepare(`UPDATE worker_attempts SET status='succeeded', receipt=?, error=NULL, updated_at=? WHERE id=? AND status='claimed' AND lease_owner=?`)
    .run(result.receipt,nowIso,attempt.id,ownerId)
   if(Number(upd.changes)!==1) return 'fenced'
   const app=get<Application|null>(db,'applications',appId,null)
   if(app){
    app.status='applied'
    app.receipt=result.receipt
    app.updated=nowIso
    app.events=[...app.events,{at:nowIso,text:`Application submitted (${result.receipt})`}]
    put(db,'applications',app.id,app)
   }
   return 'succeeded'
  }

  if(result.kind==='unsupported'){
   const upd=db.prepare(`UPDATE worker_attempts SET status='unsupported', error=?, updated_at=? WHERE id=? AND status='claimed' AND lease_owner=?`)
    .run(result.reason,nowIso,attempt.id,ownerId)
   if(Number(upd.changes)!==1) return 'fenced'
   const app=get<Application|null>(db,'applications',appId,null)
   if(app){
    app.status='needs_handoff'
    app.updated=nowIso
    app.events=[...app.events,{at:nowIso,text:'Prepared packet ready for manual form handoff'}]
    put(db,'applications',app.id,app)
    createAttention(db,{
     kind:'manual_handoff',
     dedupKey:`handoff:${app.id}`,
     title:`Manual handoff · ${app.job.company}`,
     detail:`${app.job.title} cannot be submitted automatically by the fixture connector. Use the prepared packet and job form link.`,
     action:'manual_handoff',
     applicationId:app.id,
     url:app.job.url,
     options:['mark_applied','dismiss'],
     now:nowIso,
    })
   }
   return 'handoff'
  }

  if(result.kind==='uncertain'){
   const upd=db.prepare(`UPDATE worker_attempts SET status='uncertain', error=?, updated_at=? WHERE id=? AND status='claimed' AND lease_owner=?`)
    .run(result.reason,nowIso,attempt.id,ownerId)
   if(Number(upd.changes)!==1) return 'fenced'
   const app=get<Application|null>(db,'applications',appId,null)
   if(app){
    app.status='uncertain'
    app.updated=nowIso
    app.events=[...app.events,{at:nowIso,text:`Submission outcome uncertain: ${result.reason}`}]
    put(db,'applications',app.id,app)
    createAttention(db,{
     kind:'reconcile_submission',
     dedupKey:`uncertain:${app.id}`,
     title:`Uncertain submission · ${app.job.company}`,
     detail:`Submission for ${app.job.title} timed out or returned an ambiguous result. Reconcile before retrying.`,
     action:'reconcile_submission',
     applicationId:app.id,
     url:app.job.url,
     options:['confirm_submitted','retry_safe','mark_failed'],
     now:nowIso,
    })
   }
   return 'uncertain'
  }

  const requeueAfter=Number(getMeta(db,`requeue_after:${attempt.job_id}`)||'0')
  const failuresSince=attempt.attempt_no-requeueAfter
  if(result.kind==='transient'&&failuresSince<maxAttempts){
   const delayMs=Math.min(BASE_BACKOFF_MS*Math.pow(2,Math.max(0,failuresSince-1)),MAX_BACKOFF_MS)
   const nextRetryAt=new Date(new Date(nowIso).getTime()+delayMs).toISOString()
   const upd=db.prepare(`UPDATE worker_attempts SET status='failed_transient', next_retry_at=?, error=?, updated_at=? WHERE id=? AND status='claimed' AND lease_owner=?`)
    .run(nextRetryAt,result.reason,nowIso,attempt.id,ownerId)
   if(Number(upd.changes)!==1) return 'fenced'
   const app=get<Application|null>(db,'applications',appId,null)
   if(app){
    app.status='queued'
    app.updated=nowIso
    app.events=[...app.events,{at:nowIso,text:`Transient error (attempt ${failuresSince}/${maxAttempts}); retry scheduled`}]
    put(db,'applications',app.id,app)
   }
   return 'retried'
  }

  // Permanent failure or exhausted retries
  const upd=db.prepare(`UPDATE worker_attempts SET status='failed_permanent', error=?, updated_at=? WHERE id=? AND status='claimed' AND lease_owner=?`)
   .run(result.reason,nowIso,attempt.id,ownerId)
  if(Number(upd.changes)!==1) return 'fenced'
  const app=get<Application|null>(db,'applications',appId,null)
  if(app){
   app.status='failed'
   app.updated=nowIso
   app.events=[...app.events,{at:nowIso,text:`Submission failed: ${result.reason}`}]
   put(db,'applications',app.id,app)
   createAttention(db,{
    kind:result.kind==='transient'?'retry_exhausted':'apply_failed',
    dedupKey:`failed:${app.id}:${attempt.attempt_no}`,
    title:`Application failed · ${app.job.company}`,
    detail:`Could not submit ${app.job.title}: ${result.reason}`,
    action:'apply_failed',
    applicationId:app.id,
    url:app.job.url,
    options:['dismiss'],
    now:nowIso,
   })
  }
  return 'failed'
 })
}

export async function tick(
 db:DB,
 hooks:WorkerHooks,
 opts:WorkerOptions={},
):Promise<TickResult>{
 ensureWorkerSchema(db)
 const nowFn=opts.now??(()=>new Date())
 const now=nowFn()
 const nowIso=now.toISOString()
 const ownerId=opts.ownerId??`worker-${randomUUID().slice(0,8)}`
 const leaseMs=opts.leaseMs??DEFAULT_LEASE_MS
 const timeoutMs=opts.timeoutMs??DEFAULT_TIMEOUT_MS
 const maxAttempts=opts.maxAttempts??DEFAULT_MAX_ATTEMPTS
 const connector=opts.connector??fixtureConnector
 const env=opts.env??process.env

 const summary:TickResult={
  paused:false,
  scanned:false,
  syncedAlerts:0,
  leadAlertsForwarded:0,
  discoveredJobs:0,
  enqueuedJobs:0,
  attempted:0,
  succeeded:0,
  handoffs:0,
  uncertain:0,
  retried:0,
  recovered:0,
  skippedQuota:0,
  skippedIneligible:0,
  skippedAnswers:0,
  skippedDrafts:0,
 }

 // Always recover stale leases so paused/restarted state stays clean.
 summary.recovered=recoverStaleLeases(db,nowIso)

 const initialSettings=settings(db)
 if(initialSettings.paused){
  summary.paused=true
  return summary
 }

 // 1. Periodic Gmail alert sync on its own independent schedule/lease.
 //    Lead hashes/cursor are only acked AFTER hooks.alerts succeeds; mid-sync pause or outage retries later.
 const forceGmailSync=Boolean(opts.alerts)||Boolean(opts.gmailClient)
 if(tryAcquireGmailSyncLease(db,ownerId,nowIso,leaseMs,forceGmailSync,env)){
  try{
   const synced=await syncInternal(db,{
    client:opts.gmailClient,
    alerts:opts.alerts,
    now:nowFn,
    env,
    respectPause:true,
    onLeads:async(leads)=>{
     await hooks.alerts(leads)
    },
   },'leads')
   summary.syncedAlerts=synced.alerts.length
   if(synced.ok) summary.leadAlertsForwarded=synced.leads.length
   if(synced.paused) summary.paused=true
  }catch(error){
   const cur=nowFn()
   const retryMs=Math.max(5,settings(db).intervalMinutes||60)*60_000
   recordGmailSyncResult(db,{nextSync:new Date(cur.getTime()+retryMs).toISOString(),lastError:sanitizeErrorMessage(error)})
  }finally{
   releaseGmailSyncLease(db,ownerId)
  }
 }

 // 2. Independent discovery scan on its own schedule/lease (always called with []).
 if(!settings(db).paused&&tryAcquireScanLease(db,ownerId,nowFn().toISOString(),leaseMs)){
  const intervalMs=Math.max(1,initialSettings.intervalMinutes||60)*60_000
  let nextScanIso=new Date(nowFn().getTime()+intervalMs).toISOString()
  let scanSucceeded=false
  try{
   const jobs=await hooks.scan([])
   summary.scanned=true
   summary.discoveredJobs=jobs.length
   scanSucceeded=true

   // Auto-apply enqueue for newly discovered eligible jobs; a single draft/eligibility failure never blocks the rest.
   const postScanSettings=settings(db)
   if(postScanSettings.autoApply&&!postScanSettings.paused){
    for(const job of jobs){
     if(settings(db).paused) break
     if(job.closed||isBlockedCompany(job,postScanSettings.filters?.blocked)){
      summary.skippedIneligible++
      continue
     }
     const existing=get<Application|null>(db,'applications',job.id,null)
     if(existing) continue
     let ok=false
     try{
      ok=await hooks.eligible(job)
     }catch{
      summary.skippedIneligible++
      continue
     }
     if(!ok){
      summary.skippedIneligible++
      continue
     }
     let packet:Packet
     try{
      packet=await hooks.draft(job)
     }catch(error){
      summary.skippedDrafts++
      createAttention(db,{
       kind:'draft_failed',
       dedupKey:`draft_failed:${job.id}`,
       title:`Draft failed · ${job.company}`,
       detail:`Could not prepare packet for ${job.title}: ${sanitizeErrorMessage(error)}`,
       action:'draft_failed',
       url:job.url,
       options:['dismiss'],
       now:nowFn().toISOString(),
      })
      continue
     }
     enqueue(db,job,packet,{now:nowFn().toISOString()})
     summary.enqueuedJobs++
    }
   }
  }catch(error){
   setMeta(db,'last_error',sanitizeErrorMessage(error))
   nextScanIso=new Date(nowFn().getTime()+DEFAULT_RETRY_SCAN_MS).toISOString()
  }finally{
   releaseScanLease(db,ownerId,nextScanIso,scanSucceeded?nowFn().toISOString():undefined)
  }
 }

 // 3. Drain queued / retryable application attempts
 while(!settings(db).paused){
  const claim=claimNextAttempt(db,ownerId,nowFn(),leaseMs,maxAttempts,connector)
  if(!claim) break
  if('skippedQuota' in claim){
   summary.skippedQuota++
   break
  }

  const {attempt,app}=claim
  const currentSettings=settings(db)

  // Check closed/blocked/eligibility before sending
  if(app.job.closed||isBlockedCompany(app.job,currentSettings.filters?.blocked)){
   if(releaseClaimWithoutSend(db,attempt.id,ownerId,app.id,'ineligible','Job closed or blocked company',nowFn().toISOString())){
    summary.skippedIneligible++
   }
   continue
  }

  let eligible=false
  try{
   eligible=await hooks.eligible(app.job)
  }catch{
   eligible=false
  }
  if(!eligible){
   if(releaseClaimWithoutSend(db,attempt.id,ownerId,app.id,'ineligible','Recheck marked job ineligible',nowFn().toISOString())){
    summary.skippedIneligible++
   }
   continue
  }

  // Check required answers & cover letter; if retrying after needs_answers, refresh packet via hooks.draft first.
  let packet=app.packet!
  const redraftKey=`redraft:${app.id}`
  if(getMeta(db,redraftKey)==='1'){
   try{
    const fresh=await hooks.draft(app.job)
    packet=fresh
    const stillOwned=withImmediateTx(db,()=>{
     const own=db.prepare(`SELECT 1 FROM worker_attempts WHERE id=? AND status='claimed' AND lease_owner=?`).get(attempt.id,ownerId)
     if(!own) return false
     const latestApp=get<Application|null>(db,'applications',app.id,null)
     if(latestApp){
      latestApp.packet=fresh
      latestApp.updated=nowFn().toISOString()
      put(db,'applications',app.id,latestApp)
     }
     delMeta(db,redraftKey)
     return true
    })
    if(!stillOwned) continue
   }catch(error){
    const curIso=nowFn().toISOString()
    if(releaseClaimWithoutSend(db,attempt.id,ownerId,app.id,'needs_answers','Could not refresh packet before retry',curIso)){
     createAttention(db,{
      kind:'needs_answers',
      dedupKey:`answers:${app.id}`,
      title:`Packet refresh failed · ${app.job.company}`,
      detail:`Could not rebuild packet for ${app.job.title}: ${sanitizeErrorMessage(error)}`,
      action:'needs_answers',
      applicationId:app.id,
      url:app.job.url,
      options:['retry','dismiss'],
      now:curIso,
     })
     summary.skippedDrafts++
    }
    continue
   }
  }

  const missing=missingRequiredAnswers(app.job,packet,opts.profileAnswers)
  if(missing.length>0){
   const curIso=nowFn().toISOString()
   if(releaseClaimWithoutSend(db,attempt.id,ownerId,app.id,'needs_answers','Missing required application answers',curIso)){
    createAttention(db,{
     kind:'needs_answers',
     dedupKey:`answers:${app.id}`,
     title:`Missing answers · ${app.job.company}`,
     detail:`${missing.length} required question(s) need answers before submitting ${app.job.title}.`,
     action:'needs_answers',
     applicationId:app.id,
     url:app.job.url,
     options:['retry','dismiss'],
     now:curIso,
    })
    summary.skippedAnswers++
   }
   continue
  }
  if(app.job.coverRequired&&!packet.text.trim()){
   const curIso=nowFn().toISOString()
   if(releaseClaimWithoutSend(db,attempt.id,ownerId,app.id,'needs_answers','Missing required cover letter',curIso)){
    createAttention(db,{
     kind:'needs_answers',
     dedupKey:`cover:${app.id}`,
     title:`Missing cover letter · ${app.job.company}`,
     detail:`A cover letter is required before submitting ${app.job.title}.`,
     action:'needs_answers',
     applicationId:app.id,
     url:app.job.url,
     options:['retry','dismiss'],
     now:curIso,
    })
    summary.skippedAnswers++
   }
   continue
  }

  // Check connector support BEFORE marking send started -> unsupported jobs go straight to handoff!
  if(!connector.supports(app.job)){
   const curIso=nowFn().toISOString()
   const outcome=finalizeAttempt(
    db,
    attempt,
    ownerId,
    app.id,
    {
     ok:false,
     kind:'unsupported',
     reason:'Live submission is unsupported; prepared packet is ready for manual form handoff.',
    },
    curIso,
    maxAttempts,
   )
   if(outcome==='handoff') summary.handoffs++
   continue
  }

  // Atomic pre-send gate: re-check paused, quota, and lease ownership; stamp send_started_at BEFORE send!
  const canSend=markSendStartedAtomic(db,attempt.id,ownerId,nowFn(),leaseMs)
  if(!canSend){
   releaseClaimWithoutSend(db,attempt.id,ownerId,app.id,'queued','Paused or daily quota reached before send',nowFn().toISOString())
   if(settings(db).paused){
    summary.paused=true
   }else{
    summary.skippedQuota++
   }
   break
  }

  summary.attempted++
  const result=await submitWithTimeout(
   connector,
   {
    attemptId:attempt.id,
    job:app.job,
    packet,
    idempotencyKey:attempt.idempotency_key,
   },
   {
    dryRun:!currentSettings.live,
    timeoutMs,
   },
  )
  const outcome=finalizeAttempt(db,attempt,ownerId,app.id,result,nowFn().toISOString(),maxAttempts)
  if(outcome==='succeeded') summary.succeeded++
  else if(outcome==='handoff') summary.handoffs++
  else if(outcome==='uncertain') summary.uncertain++
  else if(outcome==='retried') summary.retried++
 }

 if(settings(db).paused) summary.paused=true
 return summary
}

// Re-export label helper for env docs / tests
export {sanitizeLabel}
