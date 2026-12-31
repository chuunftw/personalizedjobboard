import {test} from 'node:test'
import assert from 'node:assert/strict'
import {openStore,list,put} from '../core/store'
import {defaults,type Job} from '../core/types'
import {hooks} from '../core/services'
import {enqueue,tick,state,syncLeads} from '../worker'
import {dryRun,sample} from '../core/demo'
import {search} from '../discovery'

test('both alert paths import job leads once without creating mail decisions',async()=>{
  const db=openStore(':memory:')
  const services=hooks(db)
  const date=new Date().toISOString()
  const linked={id:'alert-a',subject:'Your LinkedIn job alert for software intern',
    from:'alerts@linkedin.example.com',date,
    body:'<p><a href="https://www.linkedin.com/comm/jobs/view/999001?trk=eml">Software Engineering Intern - Willow Labs - Remote - US</a> Summer 2027 $35/hr USD</p>'}
  const indeed={id:'alert-b',subject:'Indeed Job Alert: Internships',
    from:'alert@indeed.example.com',date,
    body:'Frontend Engineering Intern - Maple Cloud - New York, NY\nSummer 2027 $36/hr USD\nhttps://www.indeed.com/rc/clk?jk=abcd1234ef'}
  try {
    await tick(db,services,{alerts:[linked]})
    assert.equal(list<Job>(db,'jobs').length,1)
    await syncLeads(db,{alerts:[indeed,linked],onLeads:services.alerts})
    await syncLeads(db,{alerts:[indeed],onLeads:services.alerts})
    assert.deepEqual(list<Job>(db,'jobs').map(j=>j.company).sort(),['Maple Cloud','Willow Labs'])
    assert.equal(state(db).attention.length,0)
    const filters={minPay:35,strict:true,exclusivePay:true,period:'hour',currency:'USD'}
    put(db,'config','settings',{...defaults,filters})
    const results=await search(db,'',filters,false)
    assert.deepEqual(results.jobs.map(j=>j.company),['Maple Cloud'])
    for(const job of list<Job>(db,'jobs')) assert.equal(await services.eligible(job),job.company==='Maple Cloud')
  } finally {db.close()}
})
test('a scheduled scan preserves the search score before a queued dry run and respects new blocks',async()=>{
  for(const blocked of [false,true]){
    const db=openStore(':memory:')
    try {
      const packet=dryRun(db)
      const filters={query:'frontend',minScore:80}
      put(db,'config','settings',{...defaults,filters})
      const {jobs}=await search(db,filters.query,filters,false,async()=>({scores:{[sample.id]:94}}))
      assert.equal(jobs[0].score,94)
      enqueue(db,jobs[0],packet)
      if(blocked) put(db,'config','settings',{...defaults,filters:{...filters,blocked:[sample.company]}})
      const result=await tick(db,hooks(db),{alerts:[]})
      assert.equal(result.scanned,true)
      assert.equal(state(db).applications[0].status,blocked?'ineligible':'applied')
    } finally {db.close()}
  }
})
test('automatic preparation skips profiles with no usable verified facts',async()=>{
  const db=openStore(':memory:')
  try {
    const job:Job={id:'skip',source:'fixture',url:'https://example.org/skip',company:'Maple Cloud',title:'Developer',location:'Detroit'}
    for(const facts of [[],[{id:'one',text:'Unconfirmed claim',verified:false,source:'notes'}],[{id:'two',text:'Conflicting title',verified:true,source:'notes',conflict:'old title'}]]){
      put(db,'profile','current',{files:[],answers:{},facts})
      await assert.rejects(hooks(db).draft(job),/Verify profile facts/)
      assert.equal(list(db,'packets').length,0)
    }
  } finally {db.close()}
})
