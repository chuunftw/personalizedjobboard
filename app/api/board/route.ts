import {local} from '../../../core/local'
import {openStore,get,put,settings,type DB} from '../../../core/store'
import type {Job,Packet,Settings} from '../../../core/types'
import * as docs from '../../../documents'
import * as discovery from '../../../discovery'
import * as worker from '../../../worker'
import {createModel,usage} from '../../../providers'
import {hooks} from '../../../core/services'

function validSettings(s:Settings){
  return s && ['mock','gemini','openai'].includes(s.provider)
    && [s.paused,s.autoApply,s.live,s.cv,s.cover].every(x=>typeof x==='boolean')
    && [s.dailyCap,s.intervalMinutes,s.lookbackDays].every(Number.isSafeInteger)
    && s.dailyCap>=0 && s.intervalMinutes>=1 && s.lookbackDays>=1 && s.lookbackDays<=90
    && Number.isFinite(s.monthlyUSD) && s.monthlyUSD>=0
    && Array.isArray(s.feeds) && s.feeds.every(x=>typeof x==='string')
    && typeof s.label==='string' && s.filters && typeof s.filters==='object'
}

async function handle(db:DB,req:Request){
  if(req.headers.get('content-type')?.startsWith('multipart/form-data')){
    const files=(await req.formData()).getAll('files')
    if(!files.length || files.some(f=>typeof f==='string'||f.size>10000000)) throw Error()
    return docs.upload(db,files as File[])
  }
  const b=await req.json()
  const saved=get<string[]>(db,'config','saved',[])
  const job=get<Job|null>(db,'jobs',String(b.jobId),null)
  switch(b.action){
    case 'state':return {...await worker.state(db),settings:settings(db),saved,
      workerOnline:Date.now()-get(db,'runtime','heartbeat',0)<35000,
      profile:await docs.profile(db),jobs:(await discovery.search(db,'',settings(db).filters,false)).jobs,usage:await usage(db)}
    case 'settings':
      if(!validSettings(b.settings)) return {error:'Check the schedule, limits and Gmail lookback (1–90 days).'}
      if(b.settings.live) return {error:'Live submission requires an approved connector, scope and daily limit.'}
      if(b.settings.feeds.some((url:string)=>!discovery.isAllowedFeedUrl(url))) return {error:'Use a supported Greenhouse, Lever or Ashby feed URL.'}
      put(db,'config','settings',b.settings)
      break
    case 'search':return discovery.search(db,b.query||'',b.filters||{},!!b.interpret,b.background?undefined:createModel(db))
    case 'paste':return discovery.paste(db,b)
    case 'preview':
      if(!job || job.closed) return {error:'This job is unavailable.'}
      if(!docs.profile(db).facts.some(f=>f.verified && !f.conflict)) return {error:'Verify at least one fact in Profile before preparing a packet.'}
      return hooks(db).draft(job)
    case 'apply':{
      const packet=get<Packet|null>(db,'packets',String(b.packetId),null)
      if(!job||job.closed||!packet||packet.jobId!==job.id) return {error:'Preview this job again before applying.'}
      await worker.enqueue(db,job,packet)
      break
    }
    case 'saveJob':
      if(!job) throw Error()
      put(db,'config','saved',saved.includes(job.id)?saved.filter(x=>x!==job.id):[...saved,job.id])
      break
    case 'profile':await docs.saveProfile(db,b.profile);break
    case 'deleteFile':await docs.deleteFile(db,b.id);break
    case 'manual':
      if(b.job.url && !/^https?:\/\//i.test(b.job.url)) return {error:'Use a link starting with https:// or http://.'}
      await worker.manual(db,b.job,b.status,b.date);break
    case 'correct':await worker.correct(db,b.id,b.status);break
    case 'resolve':await worker.resolve(db,b.id,b.value);break
    case 'sync':await worker.syncLeads(db,{onLeads:hooks(db).alerts});break
    case 'disconnect':await worker.disconnect(db);break
    default:throw Error()
  }
  return {ok:true}
}

export async function POST(req:Request){
  if(!local(req)) return new Response(null,{status:403})
  if(Number(req.headers.get('content-length'))>32000000)
    return Response.json({error:'Upload fewer files at once.'},{status:413})
  const db=openStore()
  try {
    const result=await handle(db,req)
    return Response.json(result??{ok:true},{headers:{'Cache-Control':'no-store'}})
  } catch {
    return Response.json({error:'Could not complete this request. Check the details and try again.'},{status:400})
  } finally {db.close()}
}