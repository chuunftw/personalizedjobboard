import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {openStore,put,get,settings,type DB} from '../core/store'
import {defaults,type Alert,type Application,type Job,type Packet} from '../core/types'
import {
 enqueue,
 tick,
 state,
 manual,
 correct,
 resolve,
 type Connector,
 type WorkerHooks,
} from '../worker/index'

function makeTempDb():{db:DB;path:string;cleanup:()=>void}{
 const dir=mkdtempSync(join(tmpdir(),'job-board-worker-'))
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
 const id=overrides.id??'job-fixture-1'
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

test('enqueue is idempotent and dry-run fixture job yields receipt',async()=>{
 const {db,cleanup}=makeTempDb()
 try{
  const job=makeJob()
  const packet=makePacket(job.id)
  const first=enqueue(db,job,packet,{now:'2026-12-20T10:00:00.000Z'})
  assert.equal(first.status,'queued')

  const result=await tick(db,noopHooks(),{now:()=>new Date('2026-12-20T10:01:00.000Z')})
  assert.equal(result.attempted,1)
  assert.equal(result.succeeded,1)

  const st=state(db)
  assert.equal(st.applications.length,1)
  assert.equal(st.applications[0].status,'applied')
  assert.match(st.applications[0].receipt||'',/^dry-run-/)

  // Re-enqueue after applied does not reset status or duplicate.
  const second=enqueue(db,job,packet,{now:'2026-12-20T11:00:00.000Z'})
  assert.equal(second.status,'applied')
  assert.equal(state(db).applications.length,1)
 }finally{cleanup()}
})

test('pause halts scans and auto-apply, including pausing mid-eligibility check',async()=>{
 const {db,cleanup}=makeTempDb()
 try{
  put(db,'config','settings',{...defaults,paused:true,autoApply:true})
  const job=makeJob()
  enqueue(db,job,makePacket(job.id),{now:'2026-12-20T10:00:00.000Z'})
  let scanCalls=0
  let submitCalls=0
  const connector:Connector={
   id:'spy',
   supports:()=>true,
   submit:async()=>{submitCalls++;return {ok:true,receipt:'r-1',confirmedAt:'2026-12-20T10:01:00.000Z'}},
  }

  const pausedRes=await tick(db,noopHooks({scan:async()=>{scanCalls++;return [job]}}),{connector})
  assert.equal(pausedRes.paused,true)
  assert.equal(scanCalls,0)
  assert.equal(submitCalls,0)

  // Resume, then flip paused inside hooks.eligible before send gate.
  put(db,'config','settings',{...defaults,paused:false,autoApply:false})
  const midPauseRes=await tick(db,noopHooks({
   eligible:async()=>{
    put(db,'config','settings',{...settings(db),paused:true})
    return true
   },
  }),{connector,now:()=>new Date('2026-12-20T10:02:00.000Z')})

  assert.equal(midPauseRes.paused,true)
  assert.equal(submitCalls,0)
  assert.equal(state(db).applications[0].status,'queued')
 }finally{cleanup()}
})

test('autoApply scans, checks eligibility, drafts, and submits only eligible jobs',async()=>{
 const {db,cleanup}=makeTempDb()
 try{
  put(db,'config','settings',{...defaults,autoApply:true,dailyCap:5})
  const eligibleJob=makeJob({id:'job-ok',company:'Willow Labs'})
  const blockedJob=makeJob({id:'job-blocked',company:'Blocked Corp'})
  const closedJob=makeJob({id:'job-closed',company:'Other Co',closed:true})

  put(db,'config','settings',{...settings(db),filters:{blocked:['Blocked Corp']}})
  const res=await tick(db,noopHooks({
   scan:async()=>[eligibleJob,blockedJob,closedJob],
   eligible:async(j)=>j.id==='job-ok',
  }),{now:()=>new Date('2026-12-20T10:00:00.000Z')})

  assert.equal(res.scanned,true)
  assert.equal(res.discoveredJobs,3)
  assert.equal(res.enqueuedJobs,1)
  assert.equal(res.succeeded,1)
  assert.equal(res.skippedIneligible,2)
  const apps=state(db).applications
  assert.equal(apps.length,1)
  assert.equal(apps[0].id,'job-ok')
  assert.equal(apps[0].status,'applied')
 }finally{cleanup()}
})

test('rechecks required answers, cover letter, and daily quota cap before sending',async()=>{
 const {db,cleanup}=makeTempDb()
 try{
  put(db,'config','settings',{...defaults,dailyCap:1})
  const needsAns=makeJob({id:'job-q',questions:['Work authorization?']})
  const needsCover=makeJob({id:'job-cover',coverRequired:true})
  const ready1=makeJob({id:'job-r1'})
  const ready2=makeJob({id:'job-r2'})

  enqueue(db,needsAns,makePacket(needsAns.id,{answers:{}}),{now:'2026-12-20T09:00:00.000Z'})
  enqueue(db,needsCover,makePacket(needsCover.id,{text:'   '}),{now:'2026-12-20T09:01:00.000Z'})
  enqueue(db,ready1,makePacket(ready1.id),{now:'2026-12-20T09:02:00.000Z'})
  enqueue(db,ready2,makePacket(ready2.id),{now:'2026-12-20T09:03:00.000Z'})

  const res=await tick(db,noopHooks(),{now:()=>new Date('2026-12-20T10:00:00.000Z')})
  assert.equal(res.skippedAnswers,2)
  assert.equal(res.succeeded,1)
  assert.equal(res.skippedQuota,1)

  const apps=new Map(state(db).applications.map(a=>[a.id,a]))
  assert.equal(apps.get('job-q')?.status,'needs_answers')
  assert.equal(apps.get('job-cover')?.status,'needs_answers')
  assert.equal(apps.get('job-r1')?.status,'applied')
  assert.equal(apps.get('job-r2')?.status,'queued')
  assert.equal(state(db).attention.filter(a=>a.action==='needs_answers').length,2)

  // Next UTC day allows ready2 to submit.
  const nextDay=await tick(db,noopHooks(),{now:()=>new Date('2026-12-21T01:00:00.000Z')})
  assert.equal(nextDay.succeeded,1)
  assert.equal(get<Application>(db,'applications','job-r2',apps.get('job-r2')!).status,'applied')
 }finally{cleanup()}
})

test('unsupported live external job leaves prepared packet and creates manual handoff task',async()=>{
 const {db,cleanup}=makeTempDb()
 try{
  const liveJob=makeJob({
   id:'job-live-1',
   source:'greenhouse',
   company:'Northstar Systems',
   url:'https://example.org/boards/northstar/jobs/1',
  })
  const packet=makePacket(liveJob.id,{text:'Tailored packet text'})
  enqueue(db,liveJob,packet,{now:'2026-12-20T10:00:00.000Z'})

  const res=await tick(db,noopHooks(),{now:()=>new Date('2026-12-20T10:01:00.000Z')})
  assert.equal(res.handoffs,1)
  assert.equal(res.attempted,0)

  const st=state(db)
  assert.equal(st.applications[0].status,'needs_handoff')
  assert.equal(st.applications[0].packet?.text,'Tailored packet text')
  const handoff=st.attention.find(a=>a.action==='manual_handoff')
  assert.ok(handoff)
  assert.equal(handoff.url,liveJob.url)

  resolve(db,handoff.id,'mark_applied',{now:'2026-12-20T12:00:00.000Z'})
  assert.equal(state(db).applications[0].status,'applied')
  assert.equal(state(db).attention.length,0)
 }finally{cleanup()}
})

test('uncertain timeout blocks blind retry until human reconciliation',async()=>{
 const {db,cleanup}=makeTempDb()
 try{
  const job=makeJob({id:'job-timeout'})
  enqueue(db,job,makePacket(job.id),{now:'2026-12-20T10:00:00.000Z'})

  let calls=0
  const hangingConnector:Connector={
   id:'slow',
   supports:()=>true,
   submit:async()=>{
    calls++
    if(calls===1){
     await new Promise(r=>setTimeout(r,200))
     return {ok:true,receipt:'late',confirmedAt:'2026-12-20T10:01:00.000Z'}
    }
    return {ok:true,receipt:'retry-receipt',confirmedAt:'2026-12-20T10:02:00.000Z'}
   },
  }

  const res1=await tick(db,noopHooks(),{connector:hangingConnector,timeoutMs:30,now:()=>new Date('2026-12-20T10:00:10.000Z')})
  assert.equal(res1.uncertain,1)
  assert.equal(calls,1)
  assert.equal(state(db).applications[0].status,'uncertain')
  const att=state(db).attention.find(a=>a.action==='reconcile_submission')
  assert.ok(att)

  // Second tick MUST NOT blind-retry uncertain attempt.
  const res2=await tick(db,noopHooks(),{connector:hangingConnector,timeoutMs:30,now:()=>new Date('2026-12-20T10:05:00.000Z')})
  assert.equal(res2.attempted,0)
  assert.equal(calls,1)

  // Human explicitly clears for safe retry.
  resolve(db,att.id,'retry_safe',{now:'2026-12-20T10:06:00.000Z'})
  const res3=await tick(db,noopHooks(),{connector:hangingConnector,timeoutMs:200,now:()=>new Date('2026-12-20T10:06:05.000Z')})
  assert.equal(res3.succeeded,1)
  assert.equal(calls,2)
  assert.equal(state(db).applications[0].receipt,'retry-receipt')
  assert.equal(state(db).applications[0].status,'applied')
 }finally{cleanup()}
})

test('transient failure uses exponential backoff and stops after maxAttempts',async()=>{
 const {db,cleanup}=makeTempDb()
 try{
  const job=makeJob({id:'job-transient'})
  enqueue(db,job,makePacket(job.id),{now:'2026-12-20T10:00:00.000Z'})

  let calls=0
  const flaky:Connector={
   id:'flaky',
   supports:()=>true,
   submit:async()=>{
    calls++
    if(calls<3) return {ok:false,kind:'transient',reason:'temporary 503'}
    return {ok:true,receipt:'ok-after-retry',confirmedAt:'2026-12-20T10:05:00.000Z'}
   },
  }

  const r1=await tick(db,noopHooks(),{connector:flaky,maxAttempts:3,now:()=>new Date('2026-12-20T10:00:00.000Z')})
  assert.equal(r1.retried,1)
  assert.equal(calls,1)

  // Too early for 30s backoff.
  await tick(db,noopHooks(),{connector:flaky,maxAttempts:3,now:()=>new Date('2026-12-20T10:00:10.000Z')})
  assert.equal(calls,1)

  // After 31s backoff -> attempt 2 fails transiently (60s backoff).
  const r2=await tick(db,noopHooks(),{connector:flaky,maxAttempts:3,now:()=>new Date('2026-12-20T10:00:31.000Z')})
  assert.equal(r2.retried,1)
  assert.equal(calls,2)

  // After 61s backoff -> attempt 3 succeeds.
  const r3=await tick(db,noopHooks(),{connector:flaky,maxAttempts:3,now:()=>new Date('2026-12-20T10:01:32.000Z')})
  assert.equal(r3.succeeded,1)
  assert.equal(calls,3)
  assert.equal(state(db).applications[0].receipt,'ok-after-retry')
 }finally{cleanup()}
})

test('concurrent workers on shared SQLite file send at most one unique attempt',async()=>{
 const {db,path,cleanup}=makeTempDb()
 const db2=openStore(path)
 try{
  const job=makeJob({id:'job-race'})
  enqueue(db,job,makePacket(job.id),{now:'2026-12-20T10:00:00.000Z'})

  let calls=0
  const asyncConnector:Connector={
   id:'race-connector',
   supports:()=>true,
   submit:async()=>{
    calls++
    await new Promise(r=>setTimeout(r,25))
    return {ok:true,receipt:`race-${calls}`,confirmedAt:'2026-12-20T10:00:01.000Z'}
   },
  }

  const [r1,r2]=await Promise.all([
   tick(db,noopHooks({eligible:async()=>{await new Promise(r=>setTimeout(r,10));return true}}),{connector:asyncConnector,ownerId:'w1'}),
   tick(db2,noopHooks({eligible:async()=>{await new Promise(r=>setTimeout(r,10));return true}}),{connector:asyncConnector,ownerId:'w2'}),
  ])

  assert.equal(calls,1)
  assert.equal(r1.succeeded+r2.succeeded,1)
  const countRow=db.prepare(`SELECT COUNT(*) AS cnt FROM worker_attempts WHERE job_id='job-race' AND status='succeeded'`).get()
  assert.equal(Number(countRow?.cnt),1)
 }finally{
  db2.close()
  cleanup()
 }
})

test('crash recovery marks post-send stale lease uncertain and pre-send stale lease queued',async()=>{
 const {db,cleanup}=makeTempDb()
 try{
  const preJob=makeJob({id:'job-pre-crash'})
  const postJob=makeJob({id:'job-post-crash'})
  enqueue(db,preJob,makePacket(preJob.id),{now:'2026-12-20T10:00:00.000Z'})
  enqueue(db,postJob,makePacket(postJob.id),{now:'2026-12-20T10:00:00.000Z'})

  // Simulate pre-send crash
  db.prepare(`
   INSERT INTO worker_attempts(id,job_id,idempotency_key,status,attempt_no,lease_owner,lease_expires_at,send_started_at,created_at,updated_at)
   VALUES('a-pre','job-pre-crash','apply:job-pre-crash:a1','claimed',1,'dead-worker','2026-12-20T09:59:00.000Z',NULL,'2026-12-20T09:58:00.000Z','2026-12-20T09:58:00.000Z')
  `).run()
  const preApp=get<Application>(db,'applications','job-pre-crash',{} as Application)
  put(db,'applications','job-pre-crash',{...preApp,status:'submitting'})

  // Simulate post-send crash
  db.prepare(`
   INSERT INTO worker_attempts(id,job_id,idempotency_key,status,attempt_no,lease_owner,lease_expires_at,send_started_at,created_at,updated_at)
   VALUES('a-post','job-post-crash','apply:job-post-crash:a1','claimed',1,'dead-worker','2026-12-20T09:59:00.000Z','2026-12-20T09:58:30.000Z','2026-12-20T09:58:00.000Z','2026-12-20T09:58:30.000Z')
  `).run()
  const postApp=get<Application>(db,'applications','job-post-crash',{} as Application)
  put(db,'applications','job-post-crash',{...postApp,status:'submitting'})

  // Simulate stale scan lock
  db.prepare(`INSERT OR REPLACE INTO worker_meta(key,value) VALUES('scanning','1'),('scan_lease_expires_at','2026-12-20T09:59:00.000Z')`).run()

  const res=await tick(db,noopHooks(),{now:()=>new Date('2026-12-20T10:05:00.000Z')})
  assert.equal(res.recovered,3)
  assert.equal(res.succeeded,1) // pre-send job recovered and completed

  const apps=new Map(state(db).applications.map(a=>[a.id,a]))
  assert.equal(apps.get('job-pre-crash')?.status,'applied')
  assert.equal(apps.get('job-post-crash')?.status,'uncertain')
  assert.equal(state(db).scanning,false)
  assert.ok(state(db).attention.some(a=>a.action==='reconcile_submission'&&a.applicationId==='job-post-crash'))
 }finally{cleanup()}
})

test('manual and correct manage stage and outcome separately',()=>{
 const {db,cleanup}=makeTempDb()
 try{
  const job=makeJob({id:'job-manual'})
  const created=manual(db,job,'interview','2026-12-10T10:00:00.000Z')
  assert.equal(created.status,'interview')
  assert.equal(created.outcome,undefined)

  const rejected=correct(db,job.id,'rejected',{now:'2026-12-12T10:00:00.000Z'})
  assert.equal(rejected.status,'interview')
  assert.equal(rejected.outcome,'rejected')

  const reopened=correct(db,job.id,'interview',{now:'2026-12-13T10:00:00.000Z'})
  assert.equal(reopened.status,'interview')
  assert.equal(reopened.outcome,undefined)
 }finally{cleanup()}
})

test('failed draft for one job does not prevent next eligible job from being drafted and applied',async()=>{
 const {db,cleanup}=makeTempDb()
 try{
  put(db,'config','settings',{...defaults,autoApply:true,dailyCap:5})
  const badJob=makeJob({id:'job-bad-draft',company:'Bad Draft Co'})
  const goodJob=makeJob({id:'job-good-draft',company:'Good Draft Co'})

  const res=await tick(db,noopHooks({
   scan:async()=>[badJob,goodJob],
   eligible:async()=>true,
   draft:async(job)=>{
    if(job.id==='job-bad-draft') throw new Error('synthetic draft failure')
    return makePacket(job.id,{text:'Ready packet for Good Draft Co'})
   },
  }),{now:()=>new Date('2026-12-20T10:00:00.000Z')})

  assert.equal(res.scanned,true)
  assert.equal(res.discoveredJobs,2)
  assert.equal(res.skippedDrafts,1)
  assert.equal(res.enqueuedJobs,1)
  assert.equal(res.succeeded,1)

  const st=state(db)
  assert.equal(st.applications.length,1)
  assert.equal(st.applications[0].id,'job-good-draft')
  assert.equal(st.applications[0].status,'applied')
  assert.ok(st.attention.some(a=>a.action==='draft_failed'))
 }finally{cleanup()}
})

test('retry after missing answers refreshes packet via hooks.draft instead of sending old unanswered packet',async()=>{
 const {db,cleanup}=makeTempDb()
 try{
  const job=makeJob({id:'job-ans-retry',questions:['Work authorization?']})
  const oldPacket=makePacket(job.id,{text:'Old unanswered packet',answers:{}})
  enqueue(db,job,oldPacket,{now:'2026-12-20T09:00:00.000Z'})

  const submittedPackets:Packet[]=[]
  const spyConnector:Connector={
   id:'spy-packet',
   supports:()=>true,
   submit:async(req)=>{
    submittedPackets.push(req.packet)
    return {ok:true,receipt:'updated-receipt',confirmedAt:'2026-12-20T10:05:00.000Z'}
   },
  }

  // First tick parks job in needs_answers.
  const r1=await tick(db,noopHooks(),{connector:spyConnector,now:()=>new Date('2026-12-20T10:00:00.000Z')})
  assert.equal(r1.skippedAnswers,1)
  assert.equal(submittedPackets.length,0)
  const att=state(db).attention.find(a=>a.action==='needs_answers'&&a.applicationId===job.id)
  assert.ok(att)

  // User provides updated answers and triggers retry.
  resolve(db,att.id,'retry',{now:'2026-12-20T10:02:00.000Z'})
  const updatedPacket=makePacket(job.id,{
   id:'pkt-job-ans-retry-v2',
   text:'Updated answered packet',
   answers:{'Work authorization?':'Authorized to work'},
  })
  let draftCalls=0
  const r2=await tick(db,noopHooks({
   draft:async()=>{draftCalls++;return updatedPacket},
  }),{connector:spyConnector,now:()=>new Date('2026-12-20T10:05:00.000Z')})

  assert.equal(draftCalls,1)
  assert.equal(r2.succeeded,1)
  assert.equal(submittedPackets.length,1)
  assert.equal(submittedPackets[0].id,'pkt-job-ans-retry-v2')
  assert.equal(submittedPackets[0].answers['Work authorization?'],'Authorized to work')
  assert.equal(state(db).applications[0].packet?.id,'pkt-job-ans-retry-v2')
  assert.equal(state(db).applications[0].status,'applied')
 }finally{cleanup()}
})

test('Gmail sync uses independent lease/schedule, forwards job-alert leads once, calls scan([]), and outage never stops discovery',async()=>{
 const {db,cleanup}=makeTempDb()
 try{
  const jobLead1:Alert={
   id:'lead-1',
   from:'jobalerts-noreply@linkedin.com',
   subject:'12 new Software Engineer jobs in New York',
   body:'New jobs matching your search. One role mentions a coding challenge. View all jobs on LinkedIn.',
   date:'2026-12-20T09:30:00.000Z',
  }
  const receivedByAlerts:Alert[][]=[],receivedByScan:Alert[][]=[]
  const hooks=noopHooks({
   alerts:async(leads)=>{receivedByAlerts.push(leads)},
   scan:async(alerts)=>{receivedByScan.push(alerts);return [makeJob({id:'disc-1'})]},
  })

  // Hold discovery scan lease so scan is blocked, yet Gmail still syncs and forwards the lead once.
  state(db)
  db.prepare(`INSERT OR REPLACE INTO worker_meta(key,value) VALUES('scanning','1'),('scan_lease_expires_at','2026-12-20T10:10:00.000Z')`).run()
  const r1=await tick(db,hooks,{alerts:[jobLead1],now:()=>new Date('2026-12-20T10:00:00.000Z')})
  assert.equal(r1.scanned,false)
  assert.equal(r1.leadAlertsForwarded,1)
  assert.equal(receivedByAlerts.length,1)
  assert.equal(receivedByAlerts[0][0].id,'lead-1')
  assert.equal(state(db).attention.length,0,'pure job ad must not create attention items')

  // Same job-alert lead on next tick is deduplicated and NOT forwarded again.
  // Release scan lease and simulate Gmail outage: discovery MUST still run with scan([]).
  db.prepare(`DELETE FROM worker_meta WHERE key IN ('scanning','scan_lease_expires_at')`).run()
  const failingClient={
   fetchAlerts:async()=>{throw new Error('Gmail HTTP 503 outage')},
  }
  const r2=await tick(db,hooks,{gmailClient:failingClient,now:()=>new Date('2026-12-20T10:01:00.000Z')})
  assert.equal(r2.scanned,true)
  assert.equal(r2.discoveredJobs,1)
  assert.deepEqual(receivedByScan,[[]],'scan must always be invoked with []')
  assert.match(state(db).gmail.lastError||'',/503 outage/)

  // Re-sending the exact same job lead does not invoke hooks.alerts a second time.
  const r3=await tick(db,hooks,{alerts:[jobLead1],now:()=>new Date('2026-12-20T10:02:00.000Z')})
  assert.equal(r3.leadAlertsForwarded,0)
  assert.equal(receivedByAlerts.length,1)

  // Verify raw job-ad body was never persisted to SQLite.
  for(const tbl of ['records','worker_alert_dedup','worker_attention_meta','worker_app_meta','gmail_auth']){
   const dump=JSON.stringify(db.prepare(`SELECT * FROM ${tbl}`).all())
   assert.ok(!dump.includes('View all jobs on LinkedIn'),`Raw job ad leaked in ${tbl}`)
  }

  // Simulate expired Gmail lease recovery without affecting scan lock.
  db.prepare(`INSERT OR REPLACE INTO worker_meta(key,value) VALUES('gmail_syncing','1'),('gmail_sync_lease_expires_at','2026-12-20T09:59:00.000Z')`).run()
  const r4=await tick(db,hooks,{now:()=>new Date('2026-12-20T10:05:00.000Z')})
  assert.equal(r4.recovered,1)
 }finally{cleanup()}
})

test('stale worker finalization and release are fenced against recovered uncertain, reconciled, and newer attempts',async()=>{
 const {db,cleanup}=makeTempDb()
 try{
  const job=makeJob({id:'job-fence'})
  enqueue(db,job,makePacket(job.id),{now:'2026-12-20T10:00:00.000Z'})

  let releaseSlowSubmit!:()=>void
  const submitStarted=new Promise<void>(resolveStarted=>{
   const slowConnector:Connector={
    id:'slow-fenced',
    supports:()=>true,
    submit:async()=>{
     resolveStarted()
     await new Promise<void>(r=>{releaseSlowSubmit=r})
     return {ok:true,receipt:'stale-late-receipt',confirmedAt:'2026-12-20T10:05:00.000Z'}
    },
   }

   const tickPromise=tick(db,noopHooks(),{
    connector:slowConnector,
    ownerId:'worker-stale',
    leaseMs:100,
    timeoutMs:5_000,
    now:()=>new Date('2026-12-20T10:00:00.000Z'),
   })

   // Store promise on global for awaiting below (scoped cleanly via closure).
   void tickPromise.then(res=>{(submitStarted as unknown as {res?:unknown}).res=res})
  })

  await submitStarted

  // Simulate another worker recovering the expired lease to 'uncertain' while worker-stale is still in flight.
  const recoveredTick=await tick(db,noopHooks(),{
   ownerId:'worker-recover',
   now:()=>new Date('2026-12-20T10:02:00.000Z'),
  })
  assert.equal(recoveredTick.recovered,1)
  assert.equal(state(db).applications[0].status,'uncertain')

  // Let worker-stale complete — fencing MUST prevent it from overwriting 'uncertain' with 'stale-late-receipt'.
  releaseSlowSubmit()
  await new Promise(r=>setTimeout(r,30))

  const appAfter=state(db).applications[0]
  assert.equal(appAfter.status,'uncertain')
  assert.equal(appAfter.receipt,undefined)
  const attRow=db.prepare(`SELECT status,receipt FROM worker_attempts WHERE job_id='job-fence'`).get()
  assert.equal(attRow?.status,'uncertain')
  assert.equal(attRow?.receipt,null)

  // Also ensure reconciling to confirmed is never clobbered.
  const reconcileAtt=state(db).attention.find(a=>a.action==='reconcile_submission')!
  resolve(db,reconcileAtt.id,'confirm_submitted',{now:'2026-12-20T10:03:00.000Z'})
  assert.equal(state(db).applications[0].receipt,'manual-confirmed')
 }finally{cleanup()}
})

test('explicit requeue after failed_permanent and unsupported never sticks queued, terminal outcomes stay locked, and dailyCap=0 allows handoff',async()=>{
 const {db,cleanup}=makeTempDb()
 try{
  // 1. failed_permanent -> explicit enqueue -> succeeds (not stuck queued)
  const failJob=makeJob({id:'job-requeue-fail'})
  enqueue(db,failJob,makePacket(failJob.id),{now:'2026-12-20T09:00:00.000Z'})
  const permFail:Connector={
   id:'perm-fail',
   supports:()=>true,
   submit:async()=>({ok:false,kind:'permanent',reason:'bad payload'}),
  }
  await tick(db,noopHooks(),{connector:permFail,maxAttempts:1,now:()=>new Date('2026-12-20T09:01:00.000Z')})
  assert.equal(state(db).applications.find(a=>a.id===failJob.id)?.status,'failed')

  enqueue(db,failJob,makePacket(failJob.id,{text:'Fixed packet'}),{now:'2026-12-20T09:02:00.000Z'})
  const resRequeue=await tick(db,noopHooks(),{maxAttempts:1,now:()=>new Date('2026-12-20T09:03:00.000Z')})
  assert.equal(resRequeue.succeeded,1)
  assert.equal(state(db).applications.find(a=>a.id===failJob.id)?.status,'applied')

  // 2. Terminal outcome locked against enqueue & claim
  const termJob=makeJob({id:'job-terminal'})
  manual(db,termJob,'rejected','2026-12-20T09:00:00.000Z')
  const locked=enqueue(db,termJob,makePacket(termJob.id),{now:'2026-12-20T09:05:00.000Z'})
  assert.equal(locked.outcome,'rejected')
  const termTick=await tick(db,noopHooks(),{now:()=>new Date('2026-12-20T09:06:00.000Z')})
  assert.equal(termTick.attempted,0)

  // 3. unsupported -> explicit enqueue with supporting connector succeeds (never stuck queued)
  const liveJob=makeJob({id:'job-live-handoff',source:'greenhouse'})
  enqueue(db,liveJob,makePacket(liveJob.id),{now:'2026-12-20T09:07:00.000Z'})
  // With dailyCap=0: live unsupported job STILL moves to needs_handoff while supported fixture stays queued.
  put(db,'config','settings',{...defaults,dailyCap:0})
  const supportedHeld=makeJob({id:'job-held-cap0'})
  enqueue(db,supportedHeld,makePacket(supportedHeld.id),{now:'2026-12-20T09:08:00.000Z'})

  const cap0Res=await tick(db,noopHooks(),{now:()=>new Date('2026-12-20T09:09:00.000Z')})
  assert.equal(cap0Res.handoffs,1)
  assert.equal(cap0Res.skippedQuota,1)
  assert.equal(cap0Res.succeeded,0)
  assert.equal(state(db).applications.find(a=>a.id===liveJob.id)?.status,'needs_handoff')
  assert.equal(state(db).applications.find(a=>a.id===supportedHeld.id)?.status,'queued')

  // Re-enqueue unsupported with a supporting connector and non-zero cap -> succeeds cleanly.
  put(db,'config','settings',{...defaults,dailyCap:5})
  enqueue(db,liveJob,makePacket(liveJob.id,{text:'Updated packet'}),{now:'2026-12-20T09:10:00.000Z'})
  const customConnector:Connector={
   id:'custom',
   supports:()=>true,
   submit:async()=>({ok:true,receipt:'custom-ok',confirmedAt:'2026-12-20T09:11:00.000Z'}),
  }
  const afterHandoff=await tick(db,noopHooks(),{connector:customConnector,now:()=>new Date('2026-12-20T09:11:00.000Z')})
  assert.equal(afterHandoff.succeeded,2)
  assert.equal(state(db).applications.find(a=>a.id===liveJob.id)?.status,'applied')
 }finally{cleanup()}
})

test('mid-sync pause does not ack lead hashes or advance cursor, retrying after resume',async()=>{
 const {db,cleanup}=makeTempDb()
 try{
  const lead:Alert={
   id:'lead-pause-1',
   from:'jobalerts-noreply@linkedin.com',
   subject:'Your LinkedIn job alert for backend intern',
   body:'Backend Intern at Willow Labs',
   date:'2026-12-20T09:00:00.000Z',
  }
  let calls=0
  const pausingClient={
   fetchAlerts:async()=>{
    calls++
    if(calls===1) put(db,'config','settings',{...defaults,paused:true})
    return [lead]
   },
  }
  const seen:Alert[]=[]
  const hooks=noopHooks({alerts:async(l)=>{seen.push(...l)}})

  const r1=await tick(db,hooks,{gmailClient:pausingClient,now:()=>new Date('2026-12-20T10:00:00.000Z')})
  assert.equal(r1.paused,true)
  assert.equal(seen.length,0)
  assert.equal(state(db).gmail.lastSync,undefined)

  // Resume -> lead was NOT acked during pause so it retries and imports exactly once.
  put(db,'config','settings',{...defaults,paused:false})
  const r2=await tick(db,hooks,{gmailClient:pausingClient,now:()=>new Date('2026-12-20T10:01:00.000Z')})
  assert.equal(r2.leadAlertsForwarded,1)
  assert.equal(seen.length,1)
  assert.equal(state(db).gmail.lastSync,'2026-12-20T10:01:00.000Z')
 }finally{cleanup()}
})
