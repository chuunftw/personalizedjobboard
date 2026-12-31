import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {openStore,get,put,type DB} from '../core/store'
import type {Alert,Application,Job,Packet} from '../core/types'
import {
 correct,
 enqueue,
 manual,
 resolve,
 state,
 sync,
 tick,
 type Connector,
 type WorkerHooks,
} from '../worker/index'

function makeTempDb():{db:DB;path:string;cleanup:()=>void}{
 const dir=mkdtempSync(join(tmpdir(),'job-board-worker-manual-'))
 const path=join(dir,'board.sqlite')
 const db=openStore(path)
 return {
  db,
  path,
  cleanup:()=>{
   try{db.close()}catch{}
   rmSync(dir,{recursive:true,force:true})
  },
 }
}

function makeJob(overrides:Partial<Job>={}):Job{
 const id=overrides.id??'job-synth-1'
 return {
  id,
  title:'Software Engineering Intern',
  company:'Willow Labs',
  url:`https://example.org/jobs/${id}`,
  source:'fixture',
  location:'Remote',
  ...overrides,
 }
}

function makePacket(jobId:string,overrides:Partial<Packet>={}):Packet{
 return {
  id:`pkt-${jobId}`,
  jobId,
  text:'Prepared synthetic cover note for Willow Labs.',
  factIds:['f1'],
  answers:{},
  files:[],
  warnings:[],
  ...overrides,
 }
}

function noopHooks(overrides:Partial<WorkerHooks>={}):WorkerHooks{
 return {
  scan:async()=>[],
  draft:async(job)=>makePacket(job.id),
  eligible:async()=>true,
  alerts:async()=>{},
  ...overrides,
 }
}

function assertNoRawEmail(db:DB,secretMarker:string):void{
 const tables=[
  'records',
  'worker_alert_dedup',
  'worker_attention_meta',
  'worker_pending_matches',
  'worker_app_meta',
  'worker_meta',
  'gmail_auth',
 ]
 for(const tbl of tables){
  const dump=JSON.stringify(db.prepare(`SELECT * FROM ${tbl}`).all())
  assert.ok(!dump.includes(secretMarker),`Raw email leaked into ${tbl}`)
 }
}

test('manual review_match confirmation shares matched-event handling, URL, timestamp, deadline, identifiers, dedup, and repeat sync idempotence',async()=>{
 const {db,cleanup}=makeTempDb()
 try{
  const appA=manual(db,makeJob({id:'job-ambig-a'}),'applied','2026-12-10T09:00:00.000Z')
  const appB=manual(db,makeJob({id:'job-ambig-b'}),'applied','2026-12-10T09:05:00.000Z')
  assert.equal(appA.status,'applied')
  assert.equal(appB.status,'applied')

  const threadId='thread_ambig_1001'
  const expectedEmailUrl=`https://mail.google.com/mail/u/0/#inbox/${threadId}`
  const rawSecret='SYNTHETIC_SECRET_BODY_DO_NOT_STORE_42'
  const alertDate='2026-12-10T12:00:00.000Z'
  const expectedDue='2026-12-13T12:00:00.000Z'

  const assessmentAlert:Alert={
   id:'msg-ambig-assessment-1',
   from:'recruiting@willow.example',
   subject:'Assessment: Software Engineering Intern at Willow Labs [REQ-9001]',
   body:`${rawSecret}. Please complete this coding assessment within 3 days. Reference REQ-9001.`,
   date:alertDate,
   threadId,
  }

  // First sync creates review_match with original email URL and due date, and never persists raw email text.
  await sync(db,{alerts:[assessmentAlert],now:'2026-12-10T12:30:00.000Z'})
  assertNoRawEmail(db,rawSecret)

  const reviewItem=state(db).attention.find(a=>a.action==='review_match')
  assert.ok(reviewItem,'expected review_match attention item')
  assert.equal(reviewItem.url,expectedEmailUrl)
  assert.equal(reviewItem.due,expectedDue)
  assert.deepEqual(reviewItem.options,['job-ambig-a','job-ambig-b','ignore'])

  // User confirms the match a day later -> timeline & deadline MUST use original email timestamp, not resolution time.
  const resolved=resolve(db,reviewItem.id,'job-ambig-a',{now:'2026-12-11T15:00:00.000Z'})
  assert.equal(resolved.application?.id,'job-ambig-a')
  assert.equal(resolved.application?.status,'assessment')
  assert.equal(resolved.application?.updated,alertDate)

  const lastEvent=resolved.application?.events.at(-1)
  assert.equal(lastEvent?.at,alertDate)
  assert.equal(lastEvent?.text,'Assessment invitation (Email)')
  assert.equal(lastEvent?.emailUrl,expectedEmailUrl)

  const untouchedB=get<Application>(db,'applications','job-ambig-b',appB)
  assert.equal(untouchedB.status,'applied')
  assert.equal(untouchedB.events.length,1)

  const deadlines=state(db).attention.filter(a=>a.action==='deadline')
  assert.equal(deadlines.length,1)
  assert.equal(deadlines[0].applicationId,'job-ambig-a')
  assert.equal(deadlines[0].due,expectedDue)
  assert.equal(deadlines[0].url,expectedEmailUrl)

  // Pending match metadata is cleaned up on resolve.
  const pendingRows=db.prepare('SELECT * FROM worker_pending_matches WHERE attention_id=?').all(reviewItem.id)
  assert.equal(pendingRows.length,0)

  // Dedup row updated with app_id and semantic_key; identifiers recorded on confirmed application.
  const dedupRow=db.prepare('SELECT app_id,semantic_key FROM worker_alert_dedup WHERE app_id=?').get('job-ambig-a')
  assert.equal(dedupRow?.app_id,'job-ambig-a')
  assert.equal(dedupRow?.semantic_key,'job-ambig-a:assessment:2026-12-10')

  const metaRow=db.prepare('SELECT thread_ids,requisition_id FROM worker_app_meta WHERE app_id=?').get('job-ambig-a')
  assert.deepEqual(JSON.parse(String(metaRow?.thread_ids)),[threadId])
  assert.equal(metaRow?.requisition_id,'REQ-9001')

  // Repeat sync with exact same alert is fully idempotent.
  await sync(db,{alerts:[assessmentAlert],now:'2026-12-11T16:00:00.000Z'})
  const afterExactRepeat=get<Application>(db,'applications','job-ambig-a',appA)
  assert.equal(afterExactRepeat.events.length,2)
  assert.equal(state(db).attention.filter(a=>a.action==='deadline').length,1)
  assert.equal(state(db).attention.filter(a=>a.action==='review_match').length,0)

  // Repeat sync with new message id on same day/thread/event deduplicates semantically via recorded identifiers.
  const duplicateCopy:Alert={
   ...assessmentAlert,
   id:'msg-ambig-assessment-copy-2',
   body:'SYNTHETIC_COPY_SECRET. Coding assessment reminder within 3 days. Reference REQ-9001.',
  }
  await sync(db,{alerts:[duplicateCopy],now:'2026-12-11T17:00:00.000Z'})
  assertNoRawEmail(db,'SYNTHETIC_COPY_SECRET')
  assert.equal(get<Application>(db,'applications','job-ambig-a',appA).events.length,2)
  assert.equal(state(db).attention.filter(a=>a.action==='deadline').length,1)
  assert.equal(state(db).attention.filter(a=>a.action==='review_match').length,0)

  // Subsequent alert sharing only the recorded threadId routes automatically without ambiguity.
  const followUpInterview:Alert={
   id:'msg-thread-interview-1',
   from:'recruiting@willow.example',
   subject:'Next steps: invite you to meet',
   body:'SYNTHETIC_FOLLOWUP_SECRET. We would like to schedule a call for an interview.',
   date:'2026-12-14T10:00:00.000Z',
   threadId,
  }
  await sync(db,{alerts:[followUpInterview],now:'2026-12-14T10:30:00.000Z'})
  assertNoRawEmail(db,'SYNTHETIC_FOLLOWUP_SECRET')
  const progressed=get<Application>(db,'applications','job-ambig-a',appA)
  assert.equal(progressed.status,'interview')
  assert.equal(progressed.events.at(-1)?.emailUrl,expectedEmailUrl)
  assert.equal(state(db).attention.filter(a=>a.action==='review_match').length,0)
  assertNoRawEmail(db,rawSecret)
 }finally{cleanup()}
})

test('manual review_match confirmation enforces outcome conflict rules and avoids stage regression',async()=>{
 const {db,cleanup}=makeTempDb()
 try{
  manual(db,makeJob({id:'job-conflict-a'}),'rejected','2026-12-10T10:00:00.000Z')
  manual(db,makeJob({id:'job-conflict-b'}),'interview','2026-12-12T10:00:00.000Z')

  const offerThread='thread_offer_2002'
  const offerAlert:Alert={
   id:'msg-ambig-offer-1',
   from:'recruiting@willow.example',
   subject:'Job offer: Software Engineering Intern at Willow Labs',
   body:'SYNTHETIC_OFFER_SECRET. We are pleased to offer you the position.',
   date:'2026-12-11T10:00:00.000Z',
   threadId:offerThread,
  }

  await sync(db,{alerts:[offerAlert],now:'2026-12-11T10:30:00.000Z'})
  assertNoRawEmail(db,'SYNTHETIC_OFFER_SECRET')
  const offerReview=state(db).attention.find(a=>a.action==='review_match')
  assert.ok(offerReview)

  const resOffer=resolve(db,offerReview.id,'job-conflict-a',{now:'2026-12-11T12:00:00.000Z'})
  assert.equal(resOffer.application?.outcome,'rejected','must not overwrite existing outcome')
  const conflict=state(db).attention.find(a=>a.action==='resolve_conflict'&&a.applicationId==='job-conflict-a')
  assert.ok(conflict,'expected resolve_conflict attention item')
  assert.equal(conflict.url,`https://mail.google.com/mail/u/0/#inbox/${offerThread}`)
  assert.deepEqual(conflict.options,['rejected','offer'])

  // Older viewed alert confirmed against newer interview stage must not regress status or timestamp.
  const viewedAlert:Alert={
   id:'msg-ambig-viewed-1',
   from:'recruiting@willow.example',
   subject:'Update: Software Engineering Intern at Willow Labs',
   body:'SYNTHETIC_VIEWED_SECRET. Your application was viewed by the team.',
   date:'2026-12-11T15:00:00.000Z',
   threadId:'thread_viewed_3003',
  }
  await sync(db,{alerts:[viewedAlert],now:'2026-12-12T12:00:00.000Z'})
  assertNoRawEmail(db,'SYNTHETIC_VIEWED_SECRET')
  const viewedReview=state(db).attention.find(a=>a.action==='review_match')
  assert.ok(viewedReview)

  const resViewed=resolve(db,viewedReview.id,'job-conflict-b',{now:'2026-12-12T13:00:00.000Z'})
  assert.equal(resViewed.application?.status,'interview')
  assert.equal(resViewed.application?.updated,'2026-12-12T10:00:00.000Z')
  assert.equal(resViewed.application?.events.length,1)
 }finally{cleanup()}
})

test('correct queued and resolve retry from needs_answers both invoke draft, clear stale attention, keep unrelated items, and resubmit fresh answers',async()=>{
 const cases:[string,(db:DB,appId:string,attId:string)=>void][]=[
  ['correct queued',(db,appId)=>{correct(db,appId,'queued',{now:'2026-12-20T10:02:00.000Z'})}],
  ['resolve retry',(db,_appId,attId)=>{resolve(db,attId,'retry',{now:'2026-12-20T10:02:00.000Z'})}],
 ]

 for(const [label,triggerRetry] of cases){
  const {db,path,cleanup}=makeTempDb()
  let reopened:DB|undefined
  try{
   const job=makeJob({id:`job-retry-${label.replace(/\s+/g,'-')}`,questions:['Work authorization?']})
   const otherJob=makeJob({id:`job-other-${label.replace(/\s+/g,'-')}`,questions:['Start date?']})
   const stalePacket=makePacket(job.id,{id:`pkt-stale-${job.id}`,text:'Old unanswered packet',answers:{}})
   enqueue(db,job,stalePacket,{now:'2026-12-20T09:00:00.000Z'})
   enqueue(db,otherJob,makePacket(otherJob.id,{id:`pkt-other-${otherJob.id}`,answers:{}}),{now:'2026-12-20T09:01:00.000Z'})

   const submitted:Packet[]=[]
   const spyConnector:Connector={
    id:'spy-retry',
    supports:()=>true,
    submit:async(req)=>{
     submitted.push(req.packet)
     return {ok:true,receipt:`rcpt-${job.id}`,confirmedAt:'2026-12-20T10:05:00.000Z'}
    },
   }

   let draftCalls=0
   let profileAnswers:Record<string,string>={}
   const hooks=noopHooks({
    draft:async(j)=>{
     draftCalls++
     return makePacket(j.id,{
      id:`pkt-fresh-${j.id}-${draftCalls}`,
      text:'Fresh packet with answers',
      answers:{...profileAnswers},
     })
    },
   })

   const firstTick=await tick(db,hooks,{connector:spyConnector,now:()=>new Date('2026-12-20T10:00:00.000Z')})
   assert.equal(firstTick.skippedAnswers,2,`${label}: both jobs should park in needs_answers`)
   assert.equal(draftCalls,0)
   assert.equal(submitted.length,0)

   // Add an unrelated deadline attention on the same app to verify only needs_answers items are cleared.
   put(db,'attention',`att-deadline-${job.id}`,{
    id:`att-deadline-${job.id}`,
    title:'Assessment deadline',
    detail:'Synthetic deadline',
    action:'deadline',
    applicationId:job.id,
    due:'2026-12-25T12:00:00.000Z',
    options:['done'],
   })
   db.prepare(
    `INSERT INTO worker_attention_meta(attention_id,kind,dedup_key,app_id,candidate_ids,proposed_value,created_at) VALUES(?,?,?,?,NULL,NULL,?)`,
   ).run(`att-deadline-${job.id}`,'deadline',`deadline:${job.id}:assessment:2026-12-25`,job.id,'2026-12-20T10:00:30.000Z')

   const appBefore=get<Application>(db,'applications',job.id,{} as Application)
   assert.equal(appBefore.status,'needs_answers')
   const att=state(db).attention.find(a=>a.action==='needs_answers'&&a.applicationId===job.id)
   assert.ok(att,`${label}: expected needs_answers attention item`)

   // Retrying with still-missing answers must clear the old item then surface a fresh needs_answers item.
   triggerRetry(db,job.id,att.id)
   assert.equal(state(db).attention.filter(a=>a.action==='needs_answers'&&a.applicationId===job.id).length,0,`${label}: stale needs_answers cleared on retry`)
   assert.equal(state(db).attention.filter(a=>a.action==='needs_answers'&&a.applicationId===otherJob.id).length,1,`${label}: other app needs_answers preserved`)
   assert.equal(state(db).attention.filter(a=>a.action==='deadline'&&a.applicationId===job.id).length,1,`${label}: unrelated attention on same app preserved`)

   const stillMissingTick=await tick(db,hooks,{connector:spyConnector,now:()=>new Date('2026-12-20T10:03:00.000Z')})
   assert.equal(draftCalls,1,`${label}: must call hooks.draft on first retry`)
   assert.equal(stillMissingTick.skippedAnswers,1,`${label}: still-missing answers must park again`)
   const refreshedAtt=state(db).attention.find(a=>a.action==='needs_answers'&&a.applicationId===job.id)
   assert.ok(refreshedAtt,`${label}: fresh needs_answers must resurface on subsequent failure`)
   assert.notEqual(refreshedAtt.id,att.id)

   // Fresh answer saved before retry -> close & reopen DB -> both retry paths must redraft, clear stale attention, and submit.
   profileAnswers={'Work authorization?':'Authorized synthetic'}
   triggerRetry(db,job.id,refreshedAtt.id)
   db.close()
   reopened=openStore(path)

   const queuedApp=get<Application>(reopened,'applications',job.id,{} as Application)
   assert.equal(queuedApp.status,'queued',`${label}: should transition to queued`)
   assert.equal(state(reopened).attention.filter(a=>a.action==='needs_answers'&&a.applicationId===job.id).length,0,`${label}: stale needs_answers absent after reopen`)

   const secondTick=await tick(reopened,hooks,{connector:spyConnector,now:()=>new Date('2026-12-20T10:05:00.000Z')})
   assert.equal(draftCalls,2,`${label}: must call hooks.draft after reopen`)
   assert.equal(secondTick.succeeded,1,`${label}: must submit after redraft`)
   assert.equal(submitted.length,1)
   assert.equal(submitted[0].id,`pkt-fresh-${job.id}-2`)
   assert.equal(submitted[0].answers['Work authorization?'],'Authorized synthetic')
   const finalApp=get<Application>(reopened,'applications',job.id,{} as Application)
   assert.equal(finalApp.status,'applied')
   assert.equal(finalApp.packet?.id,`pkt-fresh-${job.id}-2`)
   assert.equal(finalApp.packet?.answers['Work authorization?'],'Authorized synthetic')
   assert.equal(state(reopened).attention.filter(a=>a.action==='needs_answers'&&a.applicationId===job.id).length,0,`${label}: no stale needs_answers after applied`)
   assert.equal(state(reopened).attention.filter(a=>a.action==='needs_answers'&&a.applicationId===otherJob.id).length,1,`${label}: other app needs_answers still preserved`)
   assert.equal(state(reopened).attention.filter(a=>a.action==='deadline'&&a.applicationId===job.id).length,1,`${label}: unrelated deadline still preserved`)
  }finally{
   try{reopened?.close()}catch{}
   cleanup()
  }
 }

 // Sanity check: correct(..., 'queued') from a non-needs_answers status does NOT force redraft.
 const {db,cleanup}=makeTempDb()
 try{
  const job=makeJob({id:'job-uncertain-no-redraft'})
  enqueue(db,job,makePacket(job.id,{id:'pkt-keep'}),{now:'2026-12-20T09:00:00.000Z'})
  db.prepare(`
   INSERT INTO worker_attempts(id,job_id,idempotency_key,status,attempt_no,lease_owner,lease_expires_at,send_started_at,created_at,updated_at)
   VALUES('a-unc','job-uncertain-no-redraft','apply:job-uncertain-no-redraft:a1','uncertain',1,'w1','2026-12-20T09:59:00.000Z','2026-12-20T09:58:00.000Z','2026-12-20T09:58:00.000Z','2026-12-20T09:58:00.000Z')
  `).run()
  manual(db,job,'uncertain','2026-12-20T09:59:00.000Z')
  correct(db,job.id,'queued',{now:'2026-12-20T10:00:00.000Z'})

  let draftCalls=0
  const submitted:Packet[]=[]
  const res=await tick(db,noopHooks({
   draft:async(j)=>{draftCalls++;return makePacket(j.id,{id:'pkt-unexpected'})},
  }),{
   connector:{
    id:'spy-keep',
    supports:()=>true,
    submit:async(req)=>{submitted.push(req.packet);return {ok:true,receipt:'rcpt-keep',confirmedAt:'2026-12-20T10:01:00.000Z'}},
   },
   now:()=>new Date('2026-12-20T10:01:00.000Z'),
  })
  assert.equal(res.succeeded,1)
  assert.equal(draftCalls,0)
  assert.equal(submitted[0].id,'pkt-keep')
 }finally{cleanup()}
})
