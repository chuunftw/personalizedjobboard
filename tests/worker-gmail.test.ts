import {test} from 'node:test'
import assert from 'node:assert/strict'
import {randomBytes} from 'node:crypto'
import {list,openStore,put} from '../core/store'
import {hooks} from '../core/services'
import {defaults,type Alert,type Job} from '../core/types'
import {
 createAuthUrl,
 disconnect,
 handleCallback,
 manual,
 resolve,
 state,
 sync,
 syncLeads,
} from '../worker/index'
import {
 buildGmailQuery,
 createOAuthGmailClient,
 getRawEncryptedTokenForTest,
 GMAIL_READONLY_SCOPE,
} from '../worker/gmail'
import {recordAppIdentifiers} from '../worker/matcher'

function makeEnv(overrides:Record<string,string>={}):NodeJS.ProcessEnv{
 return {
  NODE_ENV:'test',
  GMAIL_CLIENT_ID:'synthetic-client-id.example',
  GMAIL_CLIENT_SECRET:'synthetic-client-secret',
  GMAIL_REDIRECT_URI:'http://127.0.0.1:3000/api/gmail/callback',
  GMAIL_EXPECTED_EMAIL:'candidate@example.org',
  GMAIL_TOKEN_KEY:randomBytes(32).toString('hex'),
  ...overrides,
 }
}

function makeJob(id:string,company:string,title:string,description=''):Job{
 return {
  id,
  company,
  title,
  description,
  location:'Remote',
  source:'fixture',
  url:`https://example.org/jobs/${id}`,
 }
}

function jsonResponse(body:unknown,status=200):Response{
 return new Response(JSON.stringify(body),{
  status,
  headers:{'content-type':'application/json'},
 })
}

test('Gmail OAuth enforces readonly scope, PKCE, single-use state, expected email, and AES-256-GCM encryption',async()=>{
 const db=openStore(':memory:')
 const env=makeEnv()
 try{
  const {url}=createAuthUrl(db,{env,now:()=>new Date('2026-12-20T10:00:00.000Z')})
  const parsed=new URL(url)
  assert.equal(parsed.searchParams.get('scope'),GMAIL_READONLY_SCOPE)
  assert.equal(parsed.searchParams.get('code_challenge_method'),'S256')
  assert.equal(parsed.searchParams.get('login_hint'),'candidate@example.org')
  const stateParam=parsed.searchParams.get('state')!
  assert.ok(stateParam.length>=20)

  // Fail closed when granted scope includes ANY extra scope (send, openid, email, profile, drive).
  for(const extraScope of ['https://www.googleapis.com/auth/gmail.send','openid','email','https://www.googleapis.com/auth/drive']){
   const {url:badUrl}=createAuthUrl(db,{env,now:()=>new Date('2026-12-20T10:00:30.000Z')})
   const badState=new URL(badUrl).searchParams.get('state')!
   const badScopeFetch:typeof fetch=async(input)=>{
    const u=String(input)
    if(u.includes('oauth2.googleapis.com/token')){
     return jsonResponse({access_token:'tok-bad-scope',scope:`${GMAIL_READONLY_SCOPE} ${extraScope}`,expires_in:3600})
    }
    return jsonResponse({emailAddress:'candidate@example.org'})
   }
   await assert.rejects(
    handleCallback(db,{code:'c1',state:badState},{env,fetchImpl:badScopeFetch,now:()=>new Date('2026-12-20T10:01:00.000Z')}),
    /gmail\.readonly/,
   )
   // State was consumed (single-use) even after failure.
   await assert.rejects(
    handleCallback(db,{code:'c1',state:badState},{env,fetchImpl:badScopeFetch,now:()=>new Date('2026-12-20T10:01:00.000Z')}),
    /Invalid OAuth state/,
   )
  }

  // Fail closed on expected email mismatch.
  const {url:url2}=createAuthUrl(db,{env,now:()=>new Date('2026-12-20T10:02:00.000Z')})
  const state2=new URL(url2).searchParams.get('state')!
  const wrongEmailFetch:typeof fetch=async(input)=>{
   const u=String(input)
   if(u.includes('oauth2.googleapis.com/token')){
    return jsonResponse({access_token:'tok-wrong-email',refresh_token:'ref-wrong',scope:GMAIL_READONLY_SCOPE,expires_in:3600})
   }
   return jsonResponse({emailAddress:'other-person@example.com'})
  }
  await assert.rejects(
   handleCallback(db,{code:'c2',state:state2},{env,fetchImpl:wrongEmailFetch,now:()=>new Date('2026-12-20T10:02:10.000Z')}),
   /GMAIL_EXPECTED_EMAIL/,
  )
  assert.equal(state(db,{env}).gmail.connected,false)
  assert.equal(getRawEncryptedTokenForTest(db),undefined)

  // Happy path succeeds and stores encrypted tokens only.
  const {url:url3}=createAuthUrl(db,{env,now:()=>new Date('2026-12-20T10:03:00.000Z')})
  const state3=new URL(url3).searchParams.get('state')!
  const accessSentinel='SYNTHETIC_ACCESS_TOKEN_DO_NOT_STORE_PLAIN'
  const refreshSentinel='SYNTHETIC_REFRESH_TOKEN_DO_NOT_STORE_PLAIN'
  const goodFetch:typeof fetch=async(input)=>{
   const u=String(input)
   if(u.includes('oauth2.googleapis.com/token')){
    return jsonResponse({access_token:accessSentinel,refresh_token:refreshSentinel,scope:GMAIL_READONLY_SCOPE,expires_in:3600})
   }
   return jsonResponse({emailAddress:'Candidate@Example.ORG'})
  }
  const st=await handleCallback(db,{code:'c3',state:state3},{env,fetchImpl:goodFetch,now:()=>new Date('2026-12-20T10:03:10.000Z')})
  assert.equal(st.connected,true)
  assert.equal(st.mode,'oauth')
  assert.equal(st.scope,GMAIL_READONLY_SCOPE)
  assert.ok(!JSON.stringify(st).includes(accessSentinel))

  const enc=getRawEncryptedTokenForTest(db)!
  assert.ok(enc.startsWith('v1.'))
  assert.ok(!enc.includes(accessSentinel))
  assert.ok(!enc.includes(refreshSentinel))

  // Disconnect wipes encrypted tokens cleanly.
  const afterDisconnect=disconnect(db,env)
  assert.equal(afterDisconnect.connected,false)
  assert.equal(getRawEncryptedTokenForTest(db),undefined)
 }finally{db.close()}
})

test('Gmail query bounds lookback to 1..90 days, requires nonempty label, and refreshes expired tokens',async()=>{
 const nowMs=new Date('2026-12-20T12:00:00.000Z').getTime()
 assert.throws(()=>buildGmailQuery('',5,nowMs),/nonempty configured label/)
 assert.throws(()=>buildGmailQuery('   ',5,nowMs),/nonempty configured label/)
 assert.throws(()=>buildGmailQuery('!!!',5,nowMs),/nonempty configured label/)

 const qLabeled=buildGmailQuery('Job Alerts/2026',5,nowMs)
 assert.match(qLabeled,/label:"Job Alerts\/2026"/)
 assert.match(qLabeled,new RegExp(`after:${Math.floor((nowMs-5*86_400_000)/1000)}`))

 const qClamped=buildGmailQuery('Careers',365,nowMs)
 assert.match(qClamped,new RegExp(`after:${Math.floor((nowMs-90*86_400_000)/1000)}`))

 const db=openStore(':memory:')
 const env=makeEnv()
 try{
  put(db,'config','settings',{...defaults,label:'',lookbackDays:10})
  const {url}=createAuthUrl(db,{env,now:()=>new Date('2026-12-20T10:00:00.000Z')})
  const stParam=new URL(url).searchParams.get('state')!
  let refreshed=false
  let sawQuery=''
  let messageFetches=0

  const mockFetch:typeof fetch=async(input,init)=>{
   const u=String(input)
   if(u.includes('oauth2.googleapis.com/token')){
    const body=String(init?.body||'')
    if(body.includes('refresh_token')){
     refreshed=true
     return jsonResponse({access_token:'new-access-tok',scope:GMAIL_READONLY_SCOPE,expires_in:3600})
    }
    return jsonResponse({access_token:'initial-tok',refresh_token:'ref-tok',scope:GMAIL_READONLY_SCOPE,expires_in:1})
   }
   if(u.endsWith('/profile')){
    return jsonResponse({emailAddress:'candidate@example.org'})
   }
   if(u.includes('/messages?')){
    messageFetches++
    sawQuery=new URL(u).searchParams.get('q')||''
    return jsonResponse({messages:[{id:'m1',threadId:'thread123'}]})
   }
   if(u.includes('/messages/m1')){
    const bodyB64=Buffer.from('Thank you for applying to Software Engineer Intern at Willow Labs. Deadline: 2026-12-30','utf8').toString('base64url')
    return jsonResponse({
     id:'m1',
     threadId:'thread123',
     internalDate:String(new Date('2026-12-20T10:30:00.000Z').getTime()),
     payload:{
      mimeType:'text/plain',
      headers:[
       {name:'Subject',value:'Your application to Software Engineer Intern at Willow Labs'},
       {name:'From',value:'jobs-noreply@linkedin.com'},
      ],
      body:{data:bodyB64},
     },
    })
   }
   throw new Error(`Unexpected URL: ${u}`)
  }

  await handleCallback(db,{code:'ok',state:stParam},{env,fetchImpl:mockFetch,now:()=>new Date('2026-12-20T10:00:00.000Z')})

  // Empty label MUST block real OAuth Gmail fetch (no token refresh, no mailbox-wide /messages call).
  const blockedClient=createOAuthGmailClient(db,{env,fetchImpl:mockFetch})!
  await assert.rejects(
   blockedClient.fetchAlerts({label:'',lookbackDays:7}),
   /nonempty configured label/,
  )
  const blockedSync=await sync(db,{env,fetchImpl:mockFetch,now:()=>new Date('2026-12-20T10:30:00.000Z')})
  assert.equal(blockedSync.length,0)
  assert.equal(refreshed,false)
  assert.equal(messageFetches,0)
  assert.match(state(db,{env}).gmail.lastError||'',/nonempty configured label/)

  // Setting a nonempty label allows bounded OAuth sync and triggers refresh.
  put(db,'config','settings',{...defaults,label:'Careers',lookbackDays:10})
  manual(db,makeJob('j-willow','Willow Labs','Software Engineer Intern'),'applied','2026-12-19T09:00:00.000Z')

  // Sync after initial 1s token expiry triggers refresh and bounded query.
  const alerts=await sync(db,{env,fetchImpl:mockFetch,now:()=>new Date('2026-12-20T11:00:00.000Z')})
  assert.equal(refreshed,true)
  assert.equal(messageFetches,1)
  assert.match(sawQuery,/label:Careers/)
  assert.equal(alerts.length,1)
  assert.ok(createOAuthGmailClient(db,{env,fetchImpl:mockFetch}))

  const st=state(db,{env})
  assert.equal(st.applications[0].status,'received')
  assert.ok(st.attention.some(a=>a.action==='deadline'&&a.due?.startsWith('2026-12-30')))
 }finally{db.close()}
})

test('deterministic matching order, dedup, no regression, separate outcomes, conflicts, deadlines, and zero raw email storage',async()=>{
 const db=openStore(':memory:')
 try{
  const appReq=manual(db,makeJob('j-req','Cedar Inc.','Data Engineering Intern','Requisition REQ-2026-042'),'applied','2026-12-01T10:00:00.000Z')
  const appThread=manual(db,makeJob('j-thread','Harbor Tech','Backend Intern'),'applied','2026-12-01T10:00:00.000Z')
  recordAppIdentifiers(db,appThread,'thr-harbor-99')
  const appCoRole=manual(db,makeJob('j-corole','Willow Labs LLC','Platform Software Intern'),'applied','2026-12-01T10:00:00.000Z')
  // Ambiguous pair at same company + similar role
  manual(db,makeJob('j-amb-1','Twin Peaks Corp','Software Engineer Intern'),'applied','2026-12-01T10:00:00.000Z')
  manual(db,makeJob('j-amb-2','Twin Peaks Corp','Software Engineer Intern'),'applied','2026-12-02T10:00:00.000Z')

  const rawSecretBody='CONFIDENTIAL_RAW_BODY_SENTINEL_999'
  const rawSender='recruiter@secret-corp.example'
  const fixtureAlerts:Alert[]=[
   // 1. Thread match -> interview + named deadline
   {
    id:'a-thread-1',
    threadId:'thr-harbor-99',
    from:rawSender,
    subject:'Next steps',
    body:`We would like to schedule an interview. Please respond by January 5, 2027. ${rawSecretBody}`,
    date:'2026-12-10T10:00:00.000Z',
   },
   // 2. Older event on same thread -> MUST NOT regress from interview back to viewed!
   {
    id:'a-thread-old',
    threadId:'thr-harbor-99',
    from:'jobs-noreply@linkedin.com',
    subject:'Harbor Tech viewed your application',
    body:`Viewed ${rawSecretBody}`,
    date:'2026-12-05T10:00:00.000Z',
   },
   // 3. Requisition ID match (Indeed) -> assessment + relative deadline
   {
    id:'a-req-1',
    from:'indeedapply@indeed.com',
    subject:'Indeed Application: Coding assessment',
    body:`Please complete your assessment for [REQ-2026-042] within 3 days. ${rawSecretBody}`,
    date:'2026-12-08T10:00:00.000Z',
   },
   // 4. Company + role + timing match (LinkedIn) -> received then offer
   {
    id:'a-co-1',
    from:'jobs-noreply@linkedin.com',
    subject:'Your application to Platform Software Intern at Willow Labs',
    body:`Thank you for applying. ${rawSecretBody}`,
    date:'2026-12-03T10:00:00.000Z',
   },
   {
    id:'a-co-offer',
    from:rawSender,
    subject:'Offer: Platform Software Intern at Willow Labs',
    body:`We are pleased to offer you the position. ${rawSecretBody}`,
    date:'2026-12-12T10:00:00.000Z',
   },
   // 5. Newer conflicting outcome (rejected after offer) -> MUST create conflict, NOT overwrite!
   {
    id:'a-co-conflict',
    from:rawSender,
    subject:'Update: Platform Software Intern at Willow Labs',
    body:`Unfortunately we are not moving forward. ${rawSecretBody}`,
    date:'2026-12-14T10:00:00.000Z',
   },
   // 6. Ambiguous match (two identical Twin Peaks apps)
   {
    id:'a-amb-1',
    from:'jobs-noreply@linkedin.com',
    subject:'Your application to Software Engineer Intern at Twin Peaks Corp',
    body:`Interview invitation for Twin Peaks. ${rawSecretBody}`,
    date:'2026-12-09T10:00:00.000Z',
   },
   // 7. Unmatched LinkedIn alert
   {
    id:'a-unmatched-1',
    from:'jobs-noreply@linkedin.com',
    subject:'Your application to Mystery Role at Unknown Startup',
    body:`Thank you for applying. ${rawSecretBody}`,
    date:'2026-12-11T10:00:00.000Z',
   },
  ]

  const synced=await sync(db,{alerts:fixtureAlerts,now:'2026-12-20T12:00:00.000Z'})
  assert.ok(synced.length>=6)
  // Re-running exact same alerts deduplicates completely.
  const syncedAgain=await sync(db,{alerts:fixtureAlerts,now:'2026-12-20T12:01:00.000Z'})
  assert.equal(syncedAgain.length,0)

  const st=state(db)
  const byId=new Map(st.applications.map(a=>[a.id,a]))
  assert.equal(byId.get(appThread.id)?.status,'interview')
  assert.equal(byId.get(appThread.id)?.updated,'2026-12-10T10:00:00.000Z')
  assert.equal(byId.get(appReq.id)?.status,'assessment')
  // Outcome is separate from highest stage reached!
  assert.equal(byId.get(appCoRole.id)?.status,'received')
  assert.equal(byId.get(appCoRole.id)?.outcome,'offer')

  // Deadlines created
  assert.ok(st.attention.some(a=>a.action==='deadline'&&a.applicationId===appThread.id&&a.due?.startsWith('2027-01-05')))
  assert.ok(st.attention.some(a=>a.action==='deadline'&&a.applicationId===appReq.id&&a.due?.startsWith('2026-12-11')))

  // Conflict review created & resolvable
  const conflict=st.attention.find(a=>a.action==='resolve_conflict'&&a.applicationId===appCoRole.id)
  assert.ok(conflict)
  resolve(db,conflict.id,'rejected',{now:'2026-12-20T12:05:00.000Z'})
  assert.equal(state(db).applications.find(a=>a.id===appCoRole.id)?.outcome,'rejected')

  // Ambiguous match created & resolvable to specific candidate
  const amb=state(db).attention.find(a=>a.action==='review_match')
  assert.ok(amb)
  resolve(db,amb.id,'j-amb-2',{now:'2026-12-20T12:06:00.000Z'})
  assert.equal(state(db).applications.find(a=>a.id==='j-amb-2')?.status,'interview')
  assert.equal(state(db).applications.find(a=>a.id==='j-amb-1')?.status,'applied')

  // Unmatched review created
  assert.ok(state(db).attention.some(a=>a.action==='review_unmatched'))

  // CRITICAL privacy assertion: ZERO raw email body/sender/subject text persisted anywhere in SQLite or returned!
  const serializedReturned=JSON.stringify(synced)
  assert.ok(!serializedReturned.includes(rawSecretBody))
  assert.ok(!serializedReturned.includes(rawSender))
  assert.ok(!serializedReturned.includes('Mystery Role'))

  for(const tbl of ['records','worker_alert_dedup','worker_attention_meta','worker_app_meta','gmail_auth']){
   const rows=db.prepare(`SELECT * FROM ${tbl}`).all()
   const dump=JSON.stringify(rows)
   assert.ok(!dump.includes(rawSecretBody),`Raw body leaked in ${tbl}`)
   assert.ok(!dump.includes(rawSender),`Raw sender leaked in ${tbl}`)
   assert.ok(!dump.includes('Mystery Role'),`Raw subject leaked in ${tbl}`)
  }
 }finally{db.close()}
})

test('thread vs requisition disagreement is flagged ambiguous and older outcome is ignored',async()=>{
 const db=openStore(':memory:')
 try{
  const appA=manual(db,makeJob('j-a','Alpha Co','Backend Engineer','REQ-1001'),'applied','2026-12-01T10:00:00.000Z')
  const appB=manual(db,makeJob('j-b','Beta Co','Frontend Engineer','REQ-2002'),'rejected','2026-12-10T10:00:00.000Z')
  recordAppIdentifiers(db,appA,'thr-alpha-1')

  await sync(db,{
   alerts:[
    // Thread points to appA, requisition points to appB -> ambiguous!
    {
     id:'a-disagree',
     threadId:'thr-alpha-1',
     from:'jobs-noreply@linkedin.com',
     subject:'Interview update',
     body:'Interview scheduled for [REQ-2002].',
     date:'2026-12-12T10:00:00.000Z',
    },
    // Older offer on appB (already rejected on Dec 10) -> must NOT overwrite or conflict!
    {
     id:'a-old-offer',
     from:'jobs-noreply@indeed.com',
     subject:'Offer update',
     body:'We are pleased to offer you [REQ-2002].',
     date:'2026-12-05T10:00:00.000Z',
    },
   ],
   now:'2026-12-20T12:00:00.000Z',
  })

  const st=state(db)
  assert.ok(st.attention.some(a=>a.action==='review_match'))
  // Older conflicting outcome MUST NOT overwrite 'rejected' AND must route to review_conflict.
  assert.ok(st.attention.some(a=>a.action==='resolve_conflict'&&a.applicationId===appB.id))
  assert.equal(st.applications.find(a=>a.id===appA.id)?.status,'applied')
  assert.equal(st.applications.find(a=>a.id===appB.id)?.outcome,'rejected')
 }finally{db.close()}
})

test('pure job advertisement alerts from LinkedIn and Indeed create zero attention items',async()=>{
 const db=openStore(':memory:')
 try{
  const ads:Alert[]=[
   {
    id:'ad-li-1',
    from:'jobalerts-noreply@linkedin.com',
    subject:'Job alert: Backend Engineer — 5 new jobs',
    body:'New jobs matching your search. View all jobs. Unsubscribe from job alerts.',
    date:'2026-12-20T09:00:00.000Z',
   },
   {
    id:'ad-in-1',
    from:'alert@indeed.com',
    subject:'10 new Software Intern jobs in Austin',
    body:'See more jobs recommended for you. Includes a technical assessment.',
    date:'2026-12-20T09:05:00.000Z',
   },
  ]
  const res=await sync(db,{alerts:ads,now:'2026-12-20T12:00:00.000Z'})
  assert.equal(res.length,0)
  assert.equal(state(db).attention.length,0)
 }finally{db.close()}
})

test('manual syncLeads returns only new job-alert leads, updates tracked apps, deduplicates, and throws safe error on failure',async()=>{
 const db=openStore(':memory:')
 try{
  manual(db,makeJob('j-sync-lead','Willow Labs','Platform Intern'),'applied','2026-12-10T10:00:00.000Z')
  const mixed:Alert[]=[
   {
    id:'lead-manual-1',
    from:'jobalerts-noreply@linkedin.com',
    subject:'Job alert: Platform Intern — 3 new jobs',
    body:'New jobs matching your search. View all jobs on LinkedIn.',
    date:'2026-12-12T09:00:00.000Z',
   },
   {
    id:'status-manual-1',
    from:'jobs-noreply@linkedin.com',
    subject:'Your application to Platform Intern at Willow Labs',
    body:'Thank you for applying. We received your application.',
    date:'2026-12-12T10:00:00.000Z',
   },
  ]

  // syncLeads returns ONLY job-alert leads while still applying tracked status updates.
  const leads=await syncLeads(db,{alerts:mixed,now:'2026-12-20T12:00:00.000Z'})
  assert.equal(leads.length,1)
  assert.equal(leads[0].id,'lead-manual-1')
  assert.equal(state(db).applications.find(a=>a.id==='j-sync-lead')?.status,'received')
  assert.equal(state(db).attention.length,0)

  // Re-running syncLeads deduplicates cleanly.
  const again=await syncLeads(db,{alerts:mixed,now:'2026-12-20T12:01:00.000Z'})
  assert.equal(again.length,0)

  // Raw lead body never persisted to SQLite.
  for(const tbl of ['records','worker_alert_dedup','worker_attention_meta','worker_app_meta','gmail_auth']){
   const dump=JSON.stringify(db.prepare(`SELECT * FROM ${tbl}`).all())
   assert.ok(!dump.includes('View all jobs on LinkedIn'),`Raw lead leaked in ${tbl}`)
  }

  // Failure throws safe sanitized error and records lastError.
  await assert.rejects(
   syncLeads(db,{
    client:{fetchAlerts:async()=>{throw new Error('synthetic gmail failure')}},
    now:'2026-12-20T12:02:00.000Z',
   }),
   /synthetic gmail failure/,
  )
  assert.match(state(db).gmail.lastError||'',/synthetic gmail failure/)

  // sync() remains preserved for tracked updates (returns sanitized status alert, not raw leads).
  const tracked=await sync(db,{
   alerts:[
    {
     id:'lead-manual-2',
     from:'alert@indeed.com',
     subject:'5 new Data Intern jobs',
     body:'See more jobs recommended for you.',
     date:'2026-12-13T09:00:00.000Z',
    },
    {
     id:'status-manual-2',
     from:'jobs-noreply@indeed.com',
     subject:'Interview: Platform Intern at Willow Labs',
     body:'We would like to schedule an interview.',
     date:'2026-12-13T10:00:00.000Z',
    },
   ],
   now:'2026-12-20T12:03:00.000Z',
  })
  assert.equal(tracked.length,1)
  assert.equal(tracked[0].body,'')
  assert.equal(state(db).applications.find(a=>a.id==='j-sync-lead')?.status,'interview')
 }finally{db.close()}
})

test('job alert subjects forward as leads while app updates keep precedence and Gmail HTML links are preserved transiently',async()=>{
 const db=openStore(':memory:')
 const env=makeEnv()
 try{
  put(db,'config','settings',{...defaults,label:'Careers',lookbackDays:7})
  manual(db,makeJob('j-app-prec','Willow Labs','Software Intern'),'applied','2026-12-10T10:00:00.000Z')

  // 1. Exact subject shapes reported by integration test + application-update precedence check.
  const leads=await syncLeads(db,{
   alerts:[
    {
     id:'li-for-1',
     from:'jobalerts-noreply@linkedin.com',
     subject:'Your LinkedIn job alert for software intern',
     body:'Software Intern at Example Labs',
     date:'2026-12-15T09:00:00.000Z',
    },
    {
     id:'in-colon-1',
     from:'alert@indeed.com',
     subject:'Indeed Job Alert: Internships',
     body:'Backend Intern at Northwind',
     date:'2026-12-15T09:05:00.000Z',
    },
    {
     id:'app-prec-1',
     from:'jobs-noreply@linkedin.com',
     subject:'Job alert: Interview update for your application to Software Intern at Willow Labs',
     body:'We would like to schedule an interview.',
     date:'2026-12-15T09:10:00.000Z',
    },
   ],
   now:'2026-12-20T12:00:00.000Z',
  })
  assert.deepEqual(leads.map(l=>l.id),['li-for-1','in-colon-1'])
  assert.equal(state(db).applications.find(a=>a.id==='j-app-prec')?.status,'interview')
  assert.equal(state(db).attention.length,0)

  // 2. Gmail multipart/HTML lead extraction preserves https href links for transient lead parsing.
  const {url}=createAuthUrl(db,{env,now:()=>new Date('2026-12-20T10:00:00.000Z')})
  const stParam=new URL(url).searchParams.get('state')!
  const mockFetch:typeof fetch=async(input)=>{
   const u=String(input)
   if(u.includes('oauth2.googleapis.com/token')){
    return jsonResponse({access_token:'tok-html-test',scope:GMAIL_READONLY_SCOPE,expires_in:3600})
   }
   if(u.endsWith('/profile')){
    return jsonResponse({emailAddress:'candidate@example.org'})
   }
   if(u.includes('/messages?')){
    return jsonResponse({messages:[{id:'m-html-1',threadId:'thr-html-1'}]})
   }
   if(u.includes('/messages/m-html-1')){
    const plainB64=Buffer.from('New software intern roles available today.','utf8').toString('base64url')
    const htmlB64=Buffer.from(
     '<div><a href="https://example.org/jobs/999?ref=1&amp;src=alert">Software Intern at Cedar</a></div>',
     'utf8',
    ).toString('base64url')
    return jsonResponse({
     id:'m-html-1',
     threadId:'thr-html-1',
     internalDate:String(new Date('2026-12-20T10:15:00.000Z').getTime()),
     payload:{
      mimeType:'multipart/alternative',
      headers:[
       {name:'Subject',value:'Your LinkedIn job alert for software intern'},
       {name:'From',value:'jobalerts-noreply@linkedin.com'},
      ],
      parts:[
       {mimeType:'text/plain',body:{data:plainB64}},
       {mimeType:'text/html',body:{data:htmlB64}},
      ],
     },
    })
   }
   throw new Error(`Unexpected URL: ${u}`)
  }

  await handleCallback(db,{code:'ok',state:stParam},{env,fetchImpl:mockFetch,now:()=>new Date('2026-12-20T10:00:00.000Z')})
  const htmlLeads=await syncLeads(db,{env,fetchImpl:mockFetch,now:()=>new Date('2026-12-20T10:20:00.000Z')})
  assert.equal(htmlLeads.length,1)
  assert.match(htmlLeads[0].body,/https:\/\/example\.org\/jobs\/999\?ref=1&src=alert/)
  assert.ok(!htmlLeads[0].body.includes('<a '))
  assert.equal(state(db).attention.length,0)

  // Raw HTML link never persisted in SQLite.
  for(const tbl of ['records','worker_alert_dedup','worker_attention_meta','worker_app_meta','gmail_auth']){
   const dump=JSON.stringify(db.prepare(`SELECT * FROM ${tbl}`).all())
   assert.ok(!dump.includes('example.org/jobs/999'),`Raw HTML link leaked in ${tbl}`)
  }
 }finally{db.close()}
})

test('Gmail digests keep each listing with its own URL through discovery and replay',async()=>{
 const db=openStore(':memory:')
 const env=makeEnv()
 const now=()=>new Date('2026-12-20T12:00:00Z')
 const digests=[
  {subject:'Your LinkedIn job alert for engineering',from:'alerts@linkedin.example.com',html:
   '<p><a href="https://www.linkedin.com/jobs/view/100001">Software Engineer - Pine Labs - Boston</a></p>'+
   '<p><a href="https://www.linkedin.com/jobs/view/100002">Data Analyst - Oak Labs - Austin</a></p>'},
  {subject:'Indeed Job Alert: Design',from:'alerts@indeed.example.com',html:
   '<div><a href="https://www.indeed.com/viewjob?jk=abc123">UX Designer</a>Maple Studio - Seattle</div>'+
   '<div><a href="https://www.indeed.com/viewjob?jk=def456">SRE</a>Elm Design - Chicago</div>'},
 ]
 const fetchImpl:typeof fetch=async input=>{
  const url=new URL(String(input))
  if(url.pathname==='/token') return jsonResponse({access_token:'fixture',scope:GMAIL_READONLY_SCOPE,expires_in:3600})
  if(url.pathname.endsWith('/profile')) return jsonResponse({emailAddress:env.GMAIL_EXPECTED_EMAIL})
  if(url.pathname.endsWith('/messages')) return jsonResponse({messages:[{id:'0'},{id:'1'}]})
  const id=url.pathname.split('/').pop()!
  const {subject,from,html}=digests[Number(id)]
  const body='<p>private-marker greeting</p>'+html+'<p>private-marker footer</p><a href="https://example.org/jobs/unsubscribe?key=private-marker">Unsubscribe</a>'
  return jsonResponse({id,payload:{mimeType:'text/html',body:{data:Buffer.from(body).toString('base64url')},
   headers:[{name:'Subject',value:subject},{name:'From',value:from}]}})
 }
 try{
  put(db,'config','settings',{...defaults,label:'Careers'})
  const stateParam=new URL(createAuthUrl(db,{env,now}).url).searchParams.get('state')!
  await handleCallback(db,{code:'fixture',state:stateParam},{env,now,fetchImpl})
  const opts={env,now,fetchImpl,onLeads:hooks(db).alerts}
  assert.equal((await syncLeads(db,opts)).length,2)
  assert.equal((await syncLeads(db,opts)).length,0)
  const jobs=list<Job>(db,'jobs')
  assert.doesNotMatch(jobs.find(j=>j.company==='Elm Design')?.description??'',/Maple Studio/)
  assert.deepEqual(jobs.map(j=>[j.title,j.company,j.url]).sort(),[
   ['Data Analyst','Oak Labs','https://www.linkedin.com/jobs/view/100002'],
   ['SRE','Elm Design','https://www.indeed.com/viewjob?jk=def456'],
   ['Software Engineer','Pine Labs','https://www.linkedin.com/jobs/view/100001'],
   ['UX Designer','Maple Studio','https://www.indeed.com/viewjob?jk=abc123'],
  ])
  for(const table of ['records','worker_alert_dedup','worker_attention_meta','worker_app_meta','gmail_auth']){
   assert.doesNotMatch(JSON.stringify(db.prepare(`SELECT * FROM ${table}`).all()),/private-marker|<a href|Unsubscribe/)
  }
 }finally{db.close()}
})

test('disconnect during token refresh prevents token resurrection, and multipart footer links do not discard HTML job links',async()=>{
 const db=openStore(':memory:')
 const env=makeEnv()
 try{
  put(db,'config','settings',{...defaults,label:'Careers',lookbackDays:7})
  const {url}=createAuthUrl(db,{env,now:()=>new Date('2026-12-20T10:00:00.000Z')})
  const stParam=new URL(url).searchParams.get('state')!

  const setupFetch:typeof fetch=async(input)=>{
   const u=String(input)
   if(u.includes('oauth2.googleapis.com/token')){
    return jsonResponse({access_token:'exp-tok',refresh_token:'ref-tok',scope:GMAIL_READONLY_SCOPE,expires_in:1})
   }
   return jsonResponse({emailAddress:'candidate@example.org'})
  }
  await handleCallback(db,{code:'ok',state:stParam},{env,fetchImpl:setupFetch,now:()=>new Date('2026-12-20T10:00:00.000Z')})

  // Disconnect runs while refresh token HTTP call is in flight -> MUST NOT resurrect token!
  const disconnectRaceFetch:typeof fetch=async(input)=>{
   const u=String(input)
   if(u.includes('oauth2.googleapis.com/token')){
    disconnect(db,env)
    return jsonResponse({access_token:'resurrected-tok',scope:GMAIL_READONLY_SCOPE,expires_in:3600})
   }
   throw new Error(`Unexpected URL: ${u}`)
  }
  const client=createOAuthGmailClient(db,{env,fetchImpl:disconnectRaceFetch,now:()=>new Date('2026-12-20T10:05:00.000Z')})!
  await assert.rejects(
   client.fetchAlerts({label:'Careers',lookbackDays:7}),
   /disconnected|changed/i,
  )
  assert.equal(state(db,{env}).gmail.connected,false)
  assert.equal(getRawEncryptedTokenForTest(db),undefined)

  // Reconnect and verify pagination + multipart footer URL preservation + request timeout.
  const {url:url2}=createAuthUrl(db,{env,now:()=>new Date('2026-12-20T10:10:00.000Z')})
  const st2=new URL(url2).searchParams.get('state')!
  const pageFetch:typeof fetch=async(input)=>{
   const u=String(input)
   if(u.includes('oauth2.googleapis.com/token')){
    return jsonResponse({access_token:'fresh-tok',scope:GMAIL_READONLY_SCOPE,expires_in:3600})
   }
   if(u.endsWith('/profile')){
    return jsonResponse({emailAddress:'candidate@example.org'})
   }
   if(u.includes('/messages?')){
    const pt=new URL(u).searchParams.get('pageToken')
    if(!pt) return jsonResponse({messages:[{id:'p1',threadId:'tp1'}],nextPageToken:'page2'})
    return jsonResponse({messages:[{id:'p2',threadId:'tp2'}]})
   }
   if(u.includes('/messages/p1')){
    const plainB64=Buffer.from('Unsubscribe: https://example.org/unsubscribe','utf8').toString('base64url')
    const htmlB64=Buffer.from('<a href="https://example.org/jobs/actual-posting-42">Software Intern</a>','utf8').toString('base64url')
    return jsonResponse({
     id:'p1',threadId:'tp1',internalDate:String(new Date('2026-12-20T10:11:00.000Z').getTime()),
     payload:{
      mimeType:'multipart/alternative',
      headers:[{name:'Subject',value:'Your LinkedIn job alert for software intern'},{name:'From',value:'jobalerts-noreply@linkedin.com'}],
      parts:[{mimeType:'text/plain',body:{data:plainB64}},{mimeType:'text/html',body:{data:htmlB64}}],
     },
    })
   }
   if(u.includes('/messages/p2')){
    return jsonResponse({
     id:'p2',threadId:'tp2',internalDate:String(new Date('2026-12-20T10:12:00.000Z').getTime()),
     payload:{
      mimeType:'text/plain',
      headers:[{name:'Subject',value:'Indeed Job Alert: Internships'},{name:'From',value:'alert@indeed.com'}],
      body:{data:Buffer.from('https://example.org/jobs/page2-99','utf8').toString('base64url')},
     },
    })
   }
   throw new Error(`Unexpected URL: ${u}`)
  }
  await handleCallback(db,{code:'ok2',state:st2},{env,fetchImpl:pageFetch,now:()=>new Date('2026-12-20T10:10:00.000Z')})

  // syncLeads with onLeads failure must NOT ack leads or advance lastSync; retry delivers both pages!
  let imported:Alert[]=[]
  await assert.rejects(
   syncLeads(db,{
    env,
    fetchImpl:pageFetch,
    now:()=>new Date('2026-12-20T10:15:00.000Z'),
    onLeads:async()=>{throw new Error('importer crashed')},
   }),
   /importer crashed/,
  )
  assert.equal(state(db,{env}).gmail.lastSync,undefined)

  const okLeads=await syncLeads(db,{
   env,
   fetchImpl:pageFetch,
   now:()=>new Date('2026-12-20T10:16:00.000Z'),
   onLeads:async(leads)=>{imported=leads},
  })
  assert.equal(okLeads.length,2)
  assert.equal(imported.length,2)
  assert.match(imported[0].body,/https:\/\/example\.org\/jobs\/actual-posting-42/)
  assert.match(imported[1].body,/https:\/\/example\.org\/jobs\/page2-99/)
  assert.equal(state(db,{env}).gmail.lastSync,'2026-12-20T10:16:00.000Z')

  // Request timeout aborts cleanly.
  const hangClient=createOAuthGmailClient(db,{
   env,
   now:()=>new Date('2026-12-20T10:20:00.000Z'),
   timeoutMs:25,
   fetchImpl:(_url,init)=>new Promise((_res,rej)=>{
    init?.signal?.addEventListener('abort',()=>rej(new Error('aborted')))
   }),
  })!
  await assert.rejects(hangClient.fetchAlerts({label:'Careers',lookbackDays:7}),/timed out/)
 }finally{db.close()}
})

test('company matching rejects short substrings and partial company-only alerts',async()=>{
 const db=openStore(':memory:')
 try{
  manual(db,makeJob('j-openai','OpenAI','Research Intern'),'applied','2026-12-10T10:00:00.000Z')
  manual(db,makeJob('j-willow','Willow Labs','Platform Intern'),'applied','2026-12-10T10:00:00.000Z')

  await sync(db,{
   alerts:[
    {
     id:'short-sub-1',
     from:'jobs-noreply@linkedin.com',
     subject:'Interview: Research Intern at AI',
     body:'Interview update.',
     date:'2026-12-12T10:00:00.000Z',
    },
    {
     id:'partial-co-only-1',
     from:'jobs-noreply@linkedin.com',
     subject:'Update on your application from Willow',
     body:'Application was viewed.',
     date:'2026-12-12T11:00:00.000Z',
    },
   ],
   now:'2026-12-20T12:00:00.000Z',
  })

  assert.equal(state(db).applications.find(a=>a.id==='j-openai')?.status,'applied')
  assert.equal(state(db).applications.find(a=>a.id==='j-willow')?.status,'applied')
  assert.equal(state(db).attention.filter(a=>a.action==='review_unmatched').length,2)
 }finally{db.close()}
})

test('Gmail sync fetches >50 messages across pages, fails incomplete pagination without advancing cursor, and retries non-404 message errors while skipping 404',async()=>{
 const db=openStore(':memory:')
 const env=makeEnv()
 try{
  put(db,'config','settings',{...defaults,label:'Careers',lookbackDays:7})
  const {url}=createAuthUrl(db,{env,now:()=>new Date('2026-12-20T10:00:00.000Z')})
  const stParam=new URL(url).searchParams.get('state')!
  const authFetch:typeof fetch=async(input)=>{
   if(String(input).includes('oauth2.googleapis.com/token')){
    return jsonResponse({access_token:'tok-page-55',scope:GMAIL_READONLY_SCOPE,expires_in:3600})
   }
   return jsonResponse({emailAddress:'candidate@example.org'})
  }
  await handleCallback(db,{code:'ok',state:stParam},{env,fetchImpl:authFetch,now:()=>new Date('2026-12-20T10:00:00.000Z')})

  // 1. 55 messages across 3 pages; msg-3 returns transient 503 once, msg-4 returns 404 (deleted).
  const allIds=Array.from({length:55},(_,i)=>`msg-${i+1}`)
  let failMsg3Once=true
  const makeMsgResp=(id:string)=>{
   const bodyB64=Buffer.from(`https://example.org/jobs/${id}`,'utf8').toString('base64url')
   return jsonResponse({
    id,
    threadId:`thr-${id}`,
    internalDate:String(new Date('2026-12-20T10:01:00.000Z').getTime()),
    payload:{
     mimeType:'text/plain',
     headers:[
      {name:'Subject',value:`Indeed Job Alert: Role ${id}`},
      {name:'From',value:'alert@indeed.com'},
     ],
     body:{data:bodyB64},
    },
   })
  }
  const fetch55:typeof fetch=async(input)=>{
   const u=new URL(String(input))
   if(u.pathname.endsWith('/messages')){
    const pt=u.searchParams.get('pageToken')
    if(!pt) return jsonResponse({messages:allIds.slice(0,20).map(id=>({id})),nextPageToken:'p2'})
    if(pt==='p2') return jsonResponse({messages:allIds.slice(20,40).map(id=>({id})),nextPageToken:'p3'})
    return jsonResponse({messages:allIds.slice(40,55).map(id=>({id}))})
   }
   const id=u.pathname.split('/').pop()!
   if(id==='msg-3'&&failMsg3Once){
    failMsg3Once=false
    return jsonResponse({error:'backend unavailable'},503)
   }
   if(id==='msg-4'){
    return jsonResponse({error:'not found'},404)
   }
   return makeMsgResp(id)
  }

  // First sync hits transient 503 on msg-3 -> throws, MUST NOT advance lastSync!
  await assert.rejects(
   syncLeads(db,{env,fetchImpl:fetch55,now:()=>new Date('2026-12-20T10:05:00.000Z'),onLeads:async()=>{}}),
   /HTTP 503/,
  )
  assert.equal(state(db,{env}).gmail.lastSync,undefined)

  // Retry succeeds: fetches all 54 surviving messages (55 listed minus deleted 404 msg-4) and advances lastSync!
  const leads=await syncLeads(db,{env,fetchImpl:fetch55,now:()=>new Date('2026-12-20T10:06:00.000Z'),onLeads:async()=>{}})
  assert.equal(leads.length,54)
  assert.equal(state(db,{env}).gmail.lastSync,'2026-12-20T10:06:00.000Z')

  // 2. Endless nextPageToken exceeding page cap MUST throw incomplete error and NOT advance lastSync!
  let pageCount=0
  const endlessFetch:typeof fetch=async()=>{
   pageCount++
   return jsonResponse({messages:[{id:`endless-${pageCount}`}],nextPageToken:`next-${pageCount}`})
  }
  await assert.rejects(
   syncLeads(db,{env,fetchImpl:endlessFetch,now:()=>new Date('2026-12-20T10:20:00.000Z'),onLeads:async()=>{}}),
   /incomplete/i,
  )
  assert.equal(pageCount,20)
  assert.equal(state(db,{env}).gmail.lastSync,'2026-12-20T10:06:00.000Z')
 }finally{db.close()}
})
