import {randomUUID} from 'node:crypto'
import {get,list,put,type DB} from '../core/store'
import type {Alert,Application,Attention,Job} from '../core/types'
import {sha256Hex} from './crypto'
import {ensureWorkerSchema,withImmediateTx} from './schema'

export type AlertSource='linkedin'|'indeed'|'email'
export type AlertEvent='applied'|'received'|'viewed'|'assessment'|'interview'|'offer'|'rejected'|'withdrawn'|'unknown'

export type ParsedAlert={
 id:string
 hash:string
 source:AlertSource
 event:AlertEvent
 isJobLead:boolean
 company?:string
 role?:string
 requisitionId?:string
 threadId?:string
 date:string
 due?:string
 emailUrl?:string
}

export const STAGE_RANK:Record<string,number>={
 queued:0,
 prepared:1,
 needs_handoff:1,
 needs_answers:1,
 submitting:2,
 uncertain:3,
 failed:3,
 applied:4,
 received:5,
 viewed:6,
 assessment:7,
 interview:8,
}

export const OUTCOME_SET=new Set(['offer','rejected','withdrawn'])

const EVENT_LABEL:Record<AlertEvent,string>={
 applied:'Application submitted',
 received:'Application received',
 viewed:'Application viewed',
 assessment:'Assessment invitation',
 interview:'Interview update',
 offer:'Offer update',
 rejected:'Rejection update',
 withdrawn:'Withdrawal update',
 unknown:'Application update',
}

const SOURCE_LABEL:Record<AlertSource,string>={
 linkedin:'LinkedIn',
 indeed:'Indeed',
 email:'Email',
}

const MONTHS:Record<string,number>={
 jan:0,january:0,feb:1,february:1,mar:2,march:2,apr:3,april:3,may:4,
 jun:5,june:5,jul:6,july:6,aug:7,august:7,sep:8,sept:8,september:8,
 oct:9,october:9,nov:10,november:10,dec:11,december:11,
}

const COMPANY_SUFFIX=/\b(inc|incorporated|llc|ltd|limited|corp|corporation|co|company|plc|gmbh)\b\.?/gi
const ROLE_STOP=new Set(['the','a','an','for','at','in','of','to','and','or','with'])
const TIMING_EARLY_MS=24*60*60*1000
const TIMING_LATE_MS=120*24*60*60*1000
const CLOCK_SKEW_MS=5*60*1000

export function normalizeText(value:string):string{
 return value.toLowerCase().replace(/[^a-z0-9\s]+/g,' ').replace(/\s+/g,' ').trim()
}

export function normalizeCompany(value:string):string{
 return normalizeText(value.replace(COMPANY_SUFFIX,' '))
}

export function roleTokens(value:string):Set<string>{
 const words=normalizeText(value).split(' ').filter(w=>w.length>1&&!ROLE_STOP.has(w))
 return new Set(words)
}

function tokenOverlap(a:Set<string>,b:Set<string>):number{
 if(!a.size||!b.size) return 0
 let shared=0
 for(const tok of a) if(b.has(tok)) shared++
 return shared/Math.max(a.size,b.size)
}

export function extractRequisitionId(text:string):string|undefined{
 const patterns=[
  /\[([A-Z]{1,6}-\d[A-Z0-9-]{1,20})\]/,
  /\b(REQ-\d[A-Z0-9-]{1,20})\b/i,
  /\b(?:requisition|job\s*id|ref(?:erence)?)\s*(?:#|:|-|\s)\s*([A-Z]{0,6}-?\d[A-Z0-9-]{1,22})\b/i,
  /\breq\s*(?:#|:|\s)\s*([A-Z]{0,6}-?\d[A-Z0-9-]{1,22})\b/i,
 ]
 for(const re of patterns){
  const match=text.match(re)
  if(match?.[1]){
   const cleaned=match[1].toUpperCase().replace(/[^A-Z0-9-]/g,'')
   if(cleaned.length>=3&&cleaned.length<=24) return cleaned
  }
 }
 return undefined
}

export function extractDeadline(text:string,baseDateIso:string):string|undefined{
 const isoMatch=text.match(/\b(?:deadline|due(?:\s+date)?|respond\s+by|complete\s+(?:it\s+)?by|submit\s+by|schedule\s+by|before)\s*[:\-]?\s*(\d{4}-\d{2}-\d{2})\b/i)
 if(isoMatch?.[1]){
  const dt=new Date(`${isoMatch[1]}T23:59:59.000Z`)
  if(!Number.isNaN(dt.getTime())) return dt.toISOString()
 }

 const namedMatch=text.match(/\b(?:deadline|due(?:\s+date)?|respond\s+by|complete\s+(?:it\s+)?by|submit\s+by|schedule\s+by|before)\s*[:\-]?\s*(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+(\d{1,2})(?:,?\s*(\d{4}))?\b/i)
 if(namedMatch){
  const monthIdx=MONTHS[namedMatch[1].toLowerCase()]
  const day=Number(namedMatch[2])
  const base=new Date(baseDateIso)
  const year=namedMatch[3]?Number(namedMatch[3]):(Number.isNaN(base.getTime())?new Date().getUTCFullYear():base.getUTCFullYear())
  if(monthIdx!==undefined&&day>=1&&day<=31){
   const dt=new Date(Date.UTC(year,monthIdx,day,23,59,59,0))
   if(!Number.isNaN(base.getTime())&&!namedMatch[3]&&dt.getTime()<base.getTime()-TIMING_EARLY_MS){
    dt.setUTCFullYear(year+1)
   }
   if(!Number.isNaN(dt.getTime())) return dt.toISOString()
  }
 }

 const relMatch=text.match(/\b(?:within|in\s+the\s+next)\s+(\d{1,2})\s+(day|days|hour|hours)\b/i)
 if(relMatch){
  const qty=Number(relMatch[1])
  const unit=relMatch[2].toLowerCase()
  const base=new Date(baseDateIso)
  if(qty>0&&!Number.isNaN(base.getTime())){
   const deltaMs=unit.startsWith('hour')?qty*3_600_000:qty*86_400_000
   return new Date(base.getTime()+deltaMs).toISOString()
  }
 }

 return undefined
}

function detectSource(from:string,subject:string):AlertSource{
 const f=from.toLowerCase()
 const s=subject.toLowerCase()
 if(f.includes('linkedin.com')||f.includes('linkedin')||s.includes('linkedin')) return 'linkedin'
 if(f.includes('indeed.com')||f.includes('indeed')||s.includes('indeed application')) return 'indeed'
 return 'email'
}

function detectEvent(subject:string,body:string):AlertEvent{
 const text=`${subject}\n${body}`.toLowerCase()
 if(/\b(withdrew|withdrawn|withdrawal confirmed)\b/.test(text)) return 'withdrawn'
 if(/\b(offer of employment|job offer|pleased to offer|extending an offer|formal offer|offer letter)\b/.test(text)) return 'offer'
 if(/\b(unfortunately|not moving forward|regret to inform|decided not to proceed|other candidates|position has been filled|application was not selected|rejected)\b/.test(text)) return 'rejected'
 if(/\b(interview|schedule a call|phone screen|technical screen|speaking with our team|invite you to meet)\b/.test(text)) return 'interview'
 if(/\b(assessment|coding challenge|take[- ]home|hackerrank|codesignal|codility|online test|technical exercise)\b/.test(text)) return 'assessment'
 if(/\b(viewed your application|application was viewed|resume was viewed|reviewed your application)\b/.test(text)) return 'viewed'
 if(/\b(received your application|thank you for applying|thanks for applying|application received|application confirmed)\b/.test(text)) return 'received'
 if(/\b(your application to|application submitted|you applied to|indeed application:)\b/.test(text)) return 'applied'
 return 'unknown'
}

function extractRoleAndCompany(subject:string,body:string,source:AlertSource):{company?:string;role?:string}{
 const s=subject.trim()
 let m:RegExpMatchArray|null

 // LinkedIn: "Your application to <Role> at <Company>"
 m=s.match(/(?:your\s+)?application\s+(?:to|for)\s+(.+?)\s+at\s+([^|\-–\[]+)/i)
 if(m) return {role:m[1].trim(),company:m[2].trim()}

 // LinkedIn: "<Company> viewed your application" or "<Company> - <Role>"
 if(source==='linkedin'){
  m=s.match(/^([^|\-–]+?)\s+viewed\s+your\s+application/i)
  if(m){
   const roleInBody=body.match(/(?:for|role|position)\s*[:\-]?\s*(?:the\s+)?([^.\n,]{3,80})/i)
   return {company:m[1].trim(),role:roleInBody?.[1]?.trim()}
  }
  m=s.match(/update\s+on\s+your\s+application\s+(?:from|at)\s+([^|\-–\[]+)/i)
  if(m) return {company:m[1].trim()}
 }

 // Indeed: "Indeed Application: <Role>" / "Application status update for <Role> at <Company>"
 if(source==='indeed'){
  m=s.match(/indeed\s+application:\s*(.+?)(?:\s+at\s+([^|\-–\[]+))?$/i)
  if(m){
   let company:string|undefined=m[2]?.trim()
   if(!company){
    const cm=body.match(/\bat\s+([A-Z][A-Za-z0-9&.,' ]{1,60}?)(?:\s+(?:has|is|in|was|received|viewed)|[.\n])/)
    company=cm?.[1]?.trim()
   }
   return {role:m[1].trim(),company}
  }
 }

 // Generic: "<Action> - <Role> at <Company>" or "<Company> | <Role>"
 m=s.match(/(.+?)\s+at\s+([^|\-–\[]+?)(?:\s*[\[(]|$)/i)
 if(m){
  const rolePart=m[1].replace(/^(?:re:\s*|fwd:\s*|interview(?:\s+invitation)?[:\-]\s*|assessment(?:\s+invitation)?[:\-]\s*|offer[:\-]\s*|update(?:\s+for)?[:\-]\s*|application\s+(?:update|received|status)[:\-]\s*)/i,'').trim()
  if(rolePart.length>=2&&m[2].trim().length>=2){
   return {role:rolePart,company:m[2].trim()}
  }
 }

 // Fallback body extraction: "Company: X" / "Role: Y"
 const companyBody=body.match(/\bcompany\s*:\s*([^\n]{2,60})/i)?.[1]?.trim()
 const roleBody=body.match(/\b(?:role|position|title)\s*:\s*([^\n]{2,80})/i)?.[1]?.trim()
 return {company:companyBody,role:roleBody}
}

export function safeGmailUrl(threadId?:string):string|undefined{
 if(!threadId||!/^[a-zA-Z0-9_-]{6,64}$/.test(threadId)) return undefined
 return `https://mail.google.com/mail/u/0/#inbox/${threadId}`
}

const APP_STATUS_SUBJECT=/\b(your\s+application|application\s+(?:received|viewed|submitted|status|update)|indeed\s+application:|viewed\s+your\s+application|thank(?:s|\s+you)\s+for\s+applying|interview|assessment|coding\s+challenge|take[- ]home|offer\s+(?:of|letter|:)|job\s+offer|not\s+moving\s+forward|regret\s+to\s+inform|withdrew|withdrawn)\b/i
const JOB_AD_SUBJECT=/\b(?:\d+\s+new\s+.*jobs?|new\s+jobs?\s+(?:matching|in|for|posted)|jobs?\s+(?:matching|you\s+may\s+be\s+interested|you\s+might\s+like|for\s+you)|job\s+alerts?|recommended\s+jobs?|top\s+job\s+picks|daily\s+job\s+digest|weekly\s+job\s+digest|similar\s+jobs?|new\s+job\s+postings?|featured\s+jobs?|hiring\s+now)\b/i
const JOB_AD_BODY=/\b(view\s+all\s+jobs|see\s+more\s+jobs|unsubscribe\s+from\s+(?:this\s+)?job\s+alert|manage\s+(?:your\s+)?job\s+alerts?|new\s+jobs?\s+matching\s+your\s+search|jobs?\s+recommended\s+for\s+you|similar\s+jobs?\s+you\s+might\s+like)\b/i

function isJobLeadSubject(subject:string):boolean{
 return JOB_AD_SUBJECT.test(subject)&&!APP_STATUS_SUBJECT.test(subject)
}

function isJobLeadBody(subject:string,body:string,event:AlertEvent):boolean{
 return event==='unknown'&&!APP_STATUS_SUBJECT.test(subject)&&JOB_AD_BODY.test(body)
}

export function parseAlert(alert:Alert):ParsedAlert{
 const source=detectSource(alert.from||'',alert.subject||'')
 const subject=alert.subject||''
 const body=alert.body||''
 const leadFromSubject=isJobLeadSubject(subject)
 const event:AlertEvent=leadFromSubject?'unknown':detectEvent(subject,body)
 const isJobLead=leadFromSubject||isJobLeadBody(subject,body,event)
 const dateObj=new Date(alert.date||Date.now())
 const date=Number.isNaN(dateObj.getTime())?new Date().toISOString():dateObj.toISOString()
 const combined=`${subject}\n${body}`
 const requisitionId=isJobLead?undefined:extractRequisitionId(combined)
 const {company,role}=isJobLead?{company:undefined,role:undefined}:extractRoleAndCompany(subject,body,source)
 const due=isJobLead?undefined:extractDeadline(combined,date)
 const hash=sha256Hex(`${source}|${alert.id||''}|${alert.threadId||''}`)
 const threadId=alert.threadId&&/^[a-zA-Z0-9_-]{1,128}$/.test(alert.threadId)?alert.threadId:undefined
 return {
  id:alert.id,
  hash,
  source,
  event,
  isJobLead,
  company,
  role,
  requisitionId,
  threadId,
  date,
  due,
  emailUrl:safeGmailUrl(threadId),
 }
}

type AppMeta={threadIds:string[];requisitionId?:string;createdAt:string}

function readAppMeta(db:DB,appId:string):AppMeta|undefined{
 const row=db.prepare('SELECT thread_ids,requisition_id,created_at FROM worker_app_meta WHERE app_id=?').get(appId)
 if(!row) return undefined
 let threadIds:string[]=[]
 try{threadIds=JSON.parse(String(row.thread_ids))}catch{threadIds=[]}
 return {
  threadIds:Array.isArray(threadIds)?threadIds:[],
  requisitionId:row.requisition_id?String(row.requisition_id):undefined,
  createdAt:String(row.created_at),
 }
}

function writeAppMeta(db:DB,appId:string,meta:AppMeta):void{
 db.prepare('INSERT OR REPLACE INTO worker_app_meta(app_id,thread_ids,requisition_id,created_at) VALUES(?,?,?,?)')
  .run(appId,JSON.stringify([...new Set(meta.threadIds)]),meta.requisitionId??null,meta.createdAt)
}

export function recordAppIdentifiers(db:DB,app:Application,threadId?:string,requisitionId?:string,createdAt?:string):void{
 ensureWorkerSchema(db)
 const existing=readAppMeta(db,app.id)
 const jobReq=requisitionId||existing?.requisitionId||extractRequisitionId(`${app.job.id}\n${app.job.url}\n${app.job.description||''}`)
 const threadIds=existing?[...existing.threadIds]:[]
 if(threadId&&!threadIds.includes(threadId)) threadIds.push(threadId)
 writeAppMeta(db,app.id,{
  threadIds,
  requisitionId:jobReq,
  createdAt:existing?.createdAt||createdAt||app.updated,
 })
}

export function createAttention(
 db:DB,
 opts:{
  kind:string
  dedupKey?:string
  title:string
  detail:string
  action:string
  due?:string
  url?:string
  applicationId?:string
  options?:string[]
  candidateIds?:string[]
  proposedValue?:string
  now:string
 },
):Attention|undefined{
 if(opts.dedupKey){
  const existing=db.prepare('SELECT attention_id FROM worker_attention_meta WHERE dedup_key=?').get(opts.dedupKey)
  if(existing) return undefined
 }
 const id=`att-${randomUUID().slice(0,12)}`
 const item:Attention={
  id,
  title:opts.title,
  detail:opts.detail,
  action:opts.action,
  ...(opts.due?{due:opts.due}:{}),
  ...(opts.url?{url:opts.url}:{}),
  ...(opts.applicationId?{applicationId:opts.applicationId}:{}),
  ...(opts.options?{options:opts.options}:{}),
 }
 put(db,'attention',id,item)
 db.prepare('INSERT INTO worker_attention_meta(attention_id,kind,dedup_key,app_id,candidate_ids,proposed_value,created_at) VALUES(?,?,?,?,?,?,?)')
  .run(
   id,
   opts.kind,
   opts.dedupKey??null,
   opts.applicationId??null,
   opts.candidateIds?JSON.stringify(opts.candidateIds):null,
   opts.proposedValue??null,
   opts.now,
  )
 return item
}

export function asAlertEvent(value?:string):AlertEvent{
 return value&&value in EVENT_LABEL?(value as AlertEvent):'unknown'
}

export type MatchedAlertInput={
 hash?:string
 source:AlertSource
 event:AlertEvent
 date:string
 due?:string
 threadId?:string
 requisitionId?:string
 emailUrl?:string
}

export type MatchedAlertResult={
 app:Application
 changed:boolean
 deduplicated:boolean
 conflicts:number
 deadlines:number
 regressedSkipped:number
}

export function readPendingMatch(db:DB,attentionId:string):MatchedAlertInput|undefined{
 const row=db.prepare(
  'SELECT alert_hash,source,event,event_at,due_at,thread_id,requisition_id FROM worker_pending_matches WHERE attention_id=?',
 ).get(attentionId)
 if(!row) return undefined
 const rawSource=String(row.source)
 const source:AlertSource=rawSource==='linkedin'||rawSource==='indeed'?rawSource:'email'
 const threadId=row.thread_id?String(row.thread_id):undefined
 return {
  hash:String(row.alert_hash),
  source,
  event:asAlertEvent(String(row.event)),
  date:String(row.event_at),
  due:row.due_at?String(row.due_at):undefined,
  threadId,
  requisitionId:row.requisition_id?String(row.requisition_id):undefined,
  emailUrl:safeGmailUrl(threadId),
 }
}

export function deleteAttention(db:DB,id:string):void{
 db.prepare('DELETE FROM records WHERE bucket=? AND id=?').run('attention',id)
 db.prepare('DELETE FROM worker_attention_meta WHERE attention_id=?').run(id)
 db.prepare('DELETE FROM worker_pending_matches WHERE attention_id=?').run(id)
}

export function applyMatchedAlert(
 db:DB,
 app:Application,
 input:MatchedAlertInput,
 nowIso:string,
):MatchedAlertResult{
 const current=get<Application>(db,'applications',app.id,app)
 recordAppIdentifiers(db,current,input.threadId,input.requisitionId)

 const sourceLabel=SOURCE_LABEL[input.source]
 const eventLabel=EVENT_LABEL[input.event]
 const dayKey=input.date.slice(0,10)
 const semanticKey=`${current.id}:${input.event}:${dayKey}`
 const writeDedup=()=>{
  if(!input.hash) return
  db.prepare('INSERT OR REPLACE INTO worker_alert_dedup(alert_hash,semantic_key,source,event,app_id,event_at,processed_at) VALUES(?,?,?,?,?,?,?)')
   .run(input.hash,semanticKey,input.source,input.event,current.id,input.date,nowIso)
 }

 // 2. Semantic dedup (same app + event + UTC day)
 const dupSemantic=db.prepare('SELECT 1 FROM worker_alert_dedup WHERE semantic_key=?').get(semanticKey)
 if(dupSemantic&&!input.due){
  writeDedup()
  return {app:current,changed:false,deduplicated:true,conflicts:0,deadlines:0,regressedSkipped:0}
 }

 const eventMs=new Date(input.date).getTime()
 const currentMs=new Date(current.updated).getTime()
 const isOlder=!Number.isNaN(eventMs)&&!Number.isNaN(currentMs)&&eventMs<currentMs-CLOCK_SKEW_MS
 let changed=false
 let conflicts=0
 let deadlines=0
 let regressedSkipped=0

 if(input.event!=='unknown'){
  if(OUTCOME_SET.has(input.event)){
   if(!current.outcome){
    if(isOlder){
     regressedSkipped++
    }else{
     current.outcome=input.event
     current.updated=input.date
     current.events=[...current.events,{at:input.date,text:`${eventLabel} (${sourceLabel})`,...(input.emailUrl?{emailUrl:input.emailUrl}:{})}]
     changed=true
    }
   }else if(current.outcome!==input.event){
    // Never overwrite existing outcome; route both newer and older conflicting outcomes to review.
    const timingNote=isOlder?'an older':'a newer'
    const created=createAttention(db,{
     kind:'resolve_conflict',
     dedupKey:`conflict:${current.id}:${current.outcome}:${input.event}`,
     title:`Outcome conflict · ${current.job.company}`,
     detail:`Existing outcome "${current.outcome}" conflicts with ${timingNote} "${input.event}" update for ${current.job.title} (${sourceLabel}).`,
     action:'resolve_conflict',
     applicationId:current.id,
     url:input.emailUrl,
     options:[current.outcome,input.event],
     proposedValue:input.event,
     now:nowIso,
    })
    if(created) conflicts++
    if(isOlder) regressedSkipped++
   }
  }else if(!dupSemantic){
   const curRank=STAGE_RANK[current.status]??0
   const nextRank=STAGE_RANK[input.event]??0
   if(isOlder||nextRank<=curRank){
    regressedSkipped++
   }else{
    current.status=input.event
    current.updated=input.date
    current.events=[...current.events,{at:input.date,text:`${eventLabel} (${sourceLabel})`,...(input.emailUrl?{emailUrl:input.emailUrl}:{})}]
    changed=true
   }
  }
 }

 if(changed){
  put(db,'applications',current.id,current)
 }

 // Stated deadlines -> actionable attention tasks (never raw email text)
 if(input.due){
  const dueDay=input.due.slice(0,10)
  const created=createAttention(db,{
   kind:'deadline',
   dedupKey:`deadline:${current.id}:${input.event}:${dueDay}`,
   title:`${eventLabel} deadline · ${current.job.company}`,
   detail:`Action due by ${dueDay} for ${current.job.title} (detected via ${sourceLabel}).`,
   action:'deadline',
   due:input.due,
   applicationId:current.id,
   url:input.emailUrl||current.job.url,
   options:['done'],
   now:nowIso,
  })
  if(created) deadlines++
 }

 writeDedup()
 return {app:current,changed,deduplicated:false,conflicts,deadlines,regressedSkipped}
}

type MatchResult=
 | {kind:'matched';app:Application;via:'thread'|'requisition'|'company_role_timing'}
 | {kind:'ambiguous';candidates:Application[];reason:string}
 | {kind:'unmatched'}

function matchAlertToApplication(db:DB,parsed:ParsedAlert,apps:Application[]):MatchResult{
 if(apps.length===0) return {kind:'unmatched'}
 const metas=new Map<string,AppMeta|undefined>()
 for(const app of apps) metas.set(app.id,readAppMeta(db,app.id))

 // 1. Thread ID match (strongest)
 const threadMatches=parsed.threadId
  ?apps.filter(a=>metas.get(a.id)?.threadIds.includes(parsed.threadId!))
  :[]

 // 2. Requisition ID match
 const reqMatches=parsed.requisitionId
  ?apps.filter(a=>{
    const metaReq=metas.get(a.id)?.requisitionId
    const jobReq=metaReq||extractRequisitionId(`${a.job.id}\n${a.job.url}\n${a.job.description||''}`)
    return jobReq&&jobReq===parsed.requisitionId
   })
  :[]

 if(threadMatches.length===1&&reqMatches.length===1&&threadMatches[0].id!==reqMatches[0].id){
  return {kind:'ambiguous',candidates:[threadMatches[0],reqMatches[0]],reason:'thread and requisition ID point to different applications'}
 }
 if(threadMatches.length===1) return {kind:'matched',app:threadMatches[0],via:'thread'}
 if(threadMatches.length>1) return {kind:'ambiguous',candidates:threadMatches,reason:'multiple applications share the same thread'}
 if(reqMatches.length===1) return {kind:'matched',app:reqMatches[0],via:'requisition'}
 if(reqMatches.length>1) return {kind:'ambiguous',candidates:reqMatches,reason:'multiple applications share the same requisition ID'}

 // 3. Company + role + timing match
 if(!parsed.company) return {kind:'unmatched'}
 const alertCompany=normalizeCompany(parsed.company)
 const alertRoleTokens=parsed.role?roleTokens(parsed.role):new Set<string>()
 const alertMs=new Date(parsed.date).getTime()

function tokenMatchCompany(a:string,b:string):boolean{
 if(a===b) return true
 const shorter=a.length<=b.length?a:b
 const longer=a.length<=b.length?b:a
 // Require at least 4 chars and full word-token containment (never short substrings like "ai" or "co").
 if(shorter.length<4) return false
 const shorterTokens=shorter.split(' ').filter(Boolean)
 const longerTokens=new Set(longer.split(' ').filter(Boolean))
 if(shorterTokens.length===0) return false
 return shorterTokens.every(tok=>longerTokens.has(tok))
}

const scored:{app:Application;score:number}[]=[]
 for(const app of apps){
  const appCompany=normalizeCompany(app.job.company||'')
  if(!appCompany||!alertCompany) continue
  const companyExact=appCompany===alertCompany
  const companyStrong=alertRoleTokens.size>0?tokenMatchCompany(appCompany,alertCompany):companyExact
  if(!companyStrong) continue

  const meta=metas.get(app.id)
  const anchorMs=new Date(meta?.createdAt||app.updated).getTime()
  if(!Number.isNaN(anchorMs)&&!Number.isNaN(alertMs)){
   if(alertMs<anchorMs-TIMING_EARLY_MS||alertMs>anchorMs+TIMING_LATE_MS) continue
  }

  let roleScore=0
  if(alertRoleTokens.size>0){
   roleScore=tokenOverlap(alertRoleTokens,roleTokens(app.job.title||''))
   if(roleScore<0.5) continue
  }
  const score=(companyExact?2:1)+roleScore
  scored.push({app,score})
 }

 if(scored.length===0) return {kind:'unmatched'}
 if(scored.length===1){
  // Require role match if there is no requisition/thread match and role was present,
  // or accept exact company match when only one application exists for that company in window.
  return {kind:'matched',app:scored[0].app,via:'company_role_timing'}
 }
 scored.sort((a,b)=>b.score-a.score)
 // Only pick unambiguously when top score clearly beats runner-up and has role alignment.
 if(scored[0].score-scored[1].score>=0.5&&alertRoleTokens.size>0){
  return {kind:'matched',app:scored[0].app,via:'company_role_timing'}
 }
 return {kind:'ambiguous',candidates:scored.map(s=>s.app),reason:'multiple applications match company, role, and timing'}
}

export type LeadAckEntry={
 hash:string
 source:AlertSource
 date:string
}

export type AlertProcessResult={
 processed:number
 deduplicated:number
 matched:number
 ambiguous:number
 unmatched:number
 conflicts:number
 deadlines:number
 regressedSkipped:number
 jobLeads:number
 processedAlerts:Alert[]
 leadAlerts:Alert[]
 leadEntries:LeadAckEntry[]
}

export function ackLeadHashes(db:DB,entries:LeadAckEntry[],nowIso=new Date().toISOString()):void{
 if(entries.length===0) return
 ensureWorkerSchema(db)
 withImmediateTx(db,()=>{
  const stmt=db.prepare(
   'INSERT OR IGNORE INTO worker_alert_dedup(alert_hash,semantic_key,source,event,app_id,event_at,processed_at) VALUES(?,?,?,?,?,?,?)',
  )
  for(const entry of entries){
   stmt.run(entry.hash,null,entry.source,'job_lead',null,entry.date,nowIso)
  }
 })
}

function toSanitizedAlert(parsed:ParsedAlert):Alert{
 return {
  id:parsed.hash.slice(0,16),
  subject:`${EVENT_LABEL[parsed.event]} (${SOURCE_LABEL[parsed.source]})`,
  from:SOURCE_LABEL[parsed.source],
  body:'',
  date:parsed.date,
  ...(parsed.threadId?{threadId:parsed.threadId}:{}),
 }
}

export function processAlerts(
 db:DB,
 alerts:Alert[],
 nowIso=new Date().toISOString(),
 opts?:{deferLeads?:boolean},
):AlertProcessResult{
 ensureWorkerSchema(db)
 const deferLeads=Boolean(opts?.deferLeads)
 const result:AlertProcessResult={
  processed:0,
  deduplicated:0,
  matched:0,
  ambiguous:0,
  unmatched:0,
  conflicts:0,
  deadlines:0,
  regressedSkipped:0,
  jobLeads:0,
  processedAlerts:[],
  leadAlerts:[],
  leadEntries:[],
 }
 if(alerts.length===0) return result

 withImmediateTx(db,()=>{
  // Keep raw alerts strictly in memory during this call for job-lead forwarding only; never persist them.
  const transientByHash=new Map<string,Alert>()
  // Process chronologically so older events never race ahead of newer ones in the same batch.
  const parsedList=alerts.map(a=>{
   const parsed=parseAlert(a)
   transientByHash.set(parsed.hash,a)
   return parsed
  }).sort((a,b)=>a.date.localeCompare(b.date))

  for(const parsed of parsedList){
   // 1. Exact message dedup (hash only; raw email never persisted)
   const seen=db.prepare('SELECT 1 FROM worker_alert_dedup WHERE alert_hash=?').get(parsed.hash)
   if(seen){
    result.deduplicated++
    continue
   }

   // Pure job advertisement / digest leads: dedup by hash only, create NO attention items, forward transiently to hooks.alerts.
   if(parsed.isJobLead){
    if(!deferLeads){
     db.prepare('INSERT INTO worker_alert_dedup(alert_hash,semantic_key,source,event,app_id,event_at,processed_at) VALUES(?,?,?,?,?,?,?)')
      .run(parsed.hash,null,parsed.source,'job_lead',null,parsed.date,nowIso)
    }
    const rawLead=transientByHash.get(parsed.hash)
    if(rawLead){
     result.leadAlerts.push(rawLead)
     result.leadEntries.push({hash:parsed.hash,source:parsed.source,date:parsed.date})
    }
    result.jobLeads++
    result.processed++
    continue
   }

   // Ignore unrelated non-job email noise with no recognized event and no known source
   if(parsed.event==='unknown'&&parsed.source==='email'){
    db.prepare('INSERT INTO worker_alert_dedup(alert_hash,semantic_key,source,event,app_id,event_at,processed_at) VALUES(?,?,?,?,?,?,?)')
     .run(parsed.hash,null,parsed.source,parsed.event,null,parsed.date,nowIso)
    result.deduplicated++
    continue
   }

   const apps=list<Application>(db,'applications')
   const match=matchAlertToApplication(db,parsed,apps)
   const sourceLabel=SOURCE_LABEL[parsed.source]
   const eventLabel=EVENT_LABEL[parsed.event]

   if(match.kind==='ambiguous'){
    const ids=match.candidates.map(c=>c.id).sort()
    const dedupKey=`ambiguous:${parsed.hash.slice(0,24)}`
    const created=createAttention(db,{
     kind:'review_match',
     dedupKey,
     title:`Ambiguous alert match · ${eventLabel}`,
     detail:`A ${sourceLabel} ${eventLabel.toLowerCase()} (${parsed.date.slice(0,10)}) could not be assigned cleanly because ${match.reason}. Choose the application or ignore.`,
     action:'review_match',
     due:parsed.due,
     url:parsed.emailUrl,
     options:[...ids,'ignore'],
     candidateIds:ids,
     proposedValue:parsed.event,
     now:nowIso,
    })
    if(created){
     db.prepare(
      'INSERT INTO worker_pending_matches(attention_id,alert_hash,source,event,event_at,due_at,thread_id,requisition_id,created_at) VALUES(?,?,?,?,?,?,?,?,?)',
     ).run(
      created.id,
      parsed.hash,
      parsed.source,
      parsed.event,
      parsed.date,
      parsed.due??null,
      parsed.threadId??null,
      parsed.requisitionId??null,
      nowIso,
     )
    }
    db.prepare('INSERT INTO worker_alert_dedup(alert_hash,semantic_key,source,event,app_id,event_at,processed_at) VALUES(?,?,?,?,?,?,?)')
     .run(parsed.hash,null,parsed.source,parsed.event,null,parsed.date,nowIso)
    result.ambiguous++
    result.processed++
    result.processedAlerts.push(toSanitizedAlert(parsed))
    continue
   }

   if(match.kind==='unmatched'){
    const reqNote=parsed.requisitionId?` (ref ${parsed.requisitionId})`:''
    const dedupKey=`unmatched:${parsed.hash.slice(0,24)}`
    createAttention(db,{
     kind:'review_unmatched',
     dedupKey,
     title:`Unmatched ${sourceLabel} alert`,
     detail:`Detected ${eventLabel.toLowerCase()} on ${parsed.date.slice(0,10)}${reqNote} with no matching tracked application. Review or dismiss.`,
     action:'review_unmatched',
     url:parsed.emailUrl,
     options:['dismiss'],
     proposedValue:parsed.event,
     now:nowIso,
    })
    db.prepare('INSERT INTO worker_alert_dedup(alert_hash,semantic_key,source,event,app_id,event_at,processed_at) VALUES(?,?,?,?,?,?,?)')
     .run(parsed.hash,null,parsed.source,parsed.event,null,parsed.date,nowIso)
    result.unmatched++
    result.processed++
    result.processedAlerts.push(toSanitizedAlert(parsed))
    continue
   }

   // Matched to a specific application
   const matched=applyMatchedAlert(db,match.app,parsed,nowIso)
   if(matched.deduplicated){
    result.deduplicated++
    continue
   }
   result.conflicts+=matched.conflicts
   result.deadlines+=matched.deadlines
   result.regressedSkipped+=matched.regressedSkipped
   result.matched++
   result.processed++
   result.processedAlerts.push(toSanitizedAlert(parsed))
  }
 })

 return result
}

export function applyStatusOrOutcome(app:Application,statusOrOutcome:string,atIso:string,note:string):void{
 const value=statusOrOutcome.trim().toLowerCase()
 if(OUTCOME_SET.has(value)){
  app.outcome=value
  if(!app.status||app.status==='queued'||app.status==='prepared'||app.status==='needs_handoff'){
   app.status='applied'
  }
 }else{
  app.status=value
  // Explicit user correction to an active stage clears outcome if set.
  if(app.outcome&&value in STAGE_RANK){
   app.outcome=undefined
  }
 }
 app.updated=atIso
 app.events=[...app.events,{at:atIso,text:note}]
}
