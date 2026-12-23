// Exercise the production server and worker in a fresh, synthetic home.
import {mkdtempSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {spawn,execFileSync} from 'node:child_process'
import {once} from 'node:events'
import assert from 'node:assert/strict'
import {chromium} from 'playwright'

const env={...process.env,BOARD_HOME:mkdtempSync(join(tmpdir(),'board-smoke-')),NEXT_TELEMETRY_DISABLED:'1'}
for(const key of Object.keys(env)) if(/^(OPENAI_|GEMINI_|GMAIL_|GOOGLE_)/.test(key)) delete env[key]
const run=(...args)=>execFileSync(process.execPath,['--import','tsx',...args],{env,stdio:'inherit'})
const launch=(...args)=>spawn(process.execPath,args,{env,stdio:'inherit',windowsHide:true})
async function stop(child){
  if(!child || child.exitCode!==null || child.signalCode) return
  const done=once(child,'exit')
  child.kill()
  await done
}
const origin='http://127.0.0.1:3189'
async function action(action,fields={}){
  const response=await fetch(origin+'/api/board',{method:'POST',headers:{origin,'content-type':'application/json'},body:JSON.stringify({action,...fields})})
  const data=await response.json()
  assert.ok(response.ok && !data.error,data.error)
  return data
}
run('sample.ts')
let browser,worker
const server=launch('-r','./env.cjs','node_modules/next/dist/bin/next','start','-H','127.0.0.1','-p','3189')
try {
  for(let i=0;i<60;i++){
    if(server.exitCode!==null) throw Error('Server failed')
    try {if((await fetch(origin)).ok) break} catch {}
    await new Promise(resolve=>setTimeout(resolve,500))
  }
  const foreign=await fetch(origin+'/api/board',{method:'POST',headers:{origin:'https://example.org','content-type':'application/json'},body:JSON.stringify({action:'state'})})
  assert.equal(foreign.status,403)
  const initial=await action('state')
  assert.equal(initial.workerOnline,false)
  await assert.rejects(action('settings',{settings:{...initial.settings,live:true}}),/approved connector/)
  assert.equal((await action('state')).settings.live,false)
  await action('settings',{settings:{...initial.settings,intervalMinutes:42,cover:true,cv:true}})
  assert.equal((await action('state')).settings.intervalMinutes,42)
  assert.equal(initial.settings.live,false)
  const jobId='demo-1'
  assert.ok(initial.jobs.some(j=>j.id===jobId))
  browser=await chromium.launch({channel:process.env.BOARD_BROWSER||'chrome'})
  const page=await browser.newPage()
  const errors=[]
  page.on('pageerror',e=>errors.push(e.message))
  await page.goto(origin)
  await page.getByText('Willow Labs',{exact:false}).first().waitFor()
  worker=launch('--import','tsx','runner.ts')
  const trigger=page.getByRole('button',{name:/Published description for Software engineering intern/i})
  await trigger.hover()
  const preview=page.getByRole('dialog',{name:'Published description'})
  await preview.waitFor()
  assert.match(await preview.innerText(),/TypeScript/)
  await trigger.focus()
  await page.keyboard.press('Escape')
  await preview.waitFor({state:'hidden',timeout:3000})
  await page.mouse.move(0,0)
  await page.keyboard.press('Tab')
  await page.keyboard.press('Shift+Tab')
  await preview.waitFor({timeout:3000})
  await page.keyboard.press('Escape')
  const mobile=await browser.newPage({hasTouch:true,viewport:{width:390,height:844}})
  await mobile.goto(origin)
  await mobile.getByRole('button',{name:/Published description for Software engineering intern/i}).tap()
  await mobile.getByRole('dialog',{name:'Published description'}).waitFor({timeout:3000})
  for(const route of ['/applications','/attention']){
    await mobile.goto(origin+route)
    await mobile.waitForLoadState('networkidle')
    const box=await mobile.locator('.mobile-topbar').boundingBox()
    assert.ok(box && box.height<100,'Mobile header should leave the page content visible')
  }
  await mobile.close()
  if(process.env.BOARD_SCREENSHOTS){
    for(const route of ['applications','attention','profile','settings','']){
      await page.goto(origin+'/'+route)
      await page.waitForLoadState('networkidle')
      await page.screenshot({path:join(tmpdir(),'board-'+(route||'find')+'.png')})
      await page.setViewportSize({width:390,height:844})
      await page.waitForTimeout(400)
      await page.screenshot({path:join(tmpdir(),'board-mobile-'+(route||'find')+'.png')})
      await page.setViewportSize({width:1280,height:800})
    }
  }
  const input=page.locator('#job-search-input')
  await input.fill('TypeScript')
  const searched=page.waitForResponse(r=>r.url().endsWith('/api/board') && r.request().postDataJSON()?.action==='search',{timeout:5000})
  await input.press('Enter')
  assert.ok((await searched).ok())
  await trigger.focus()
  await preview.waitFor({timeout:3000})
  const scroll=await page.evaluate(()=>window.scrollY)
  await action('paste',{title:'TypeScript developer',company:'Pine Street',url:'https://example.org/jobs/4',description:'Build TypeScript tools.'})
  await page.getByText('Pine Street',{exact:false}).first().waitFor({timeout:22000})
  assert.equal(await input.inputValue(),'TypeScript')
  assert.ok(await trigger.evaluate(el=>el===document.activeElement))
  assert.equal(await page.evaluate(()=>window.scrollY),scroll)
  assert.ok(await preview.isVisible())
  await page.close()
  await new Promise(resolve=>setTimeout(resolve,2500))
  assert.equal(worker.exitCode,null)
  assert.equal((await action('state')).workerOnline,true)
  await stop(worker)
  assert.deepEqual(errors,[])
  const payload=new FormData()
  payload.append('files',new Blob(['Created reports using SQL.'],{type:'text/plain'}),'notes.txt')
  payload.append('files',new Blob(['invalid'],{type:'application/pdf'}),'invalid.pdf')
  const uploaded=await fetch(origin+'/api/board',{method:'POST',headers:{origin},body:payload})
  assert.equal(uploaded.status,200)
  const profile=await uploaded.json()
  assert.ok(profile.files.some(f=>f.error))
  assert.ok(profile.files.some(f=>f.preview.includes('SQL')))
  const packet=await action('preview',{jobId})
  assert.ok(!packet.text.includes('SQL'))
  assert.equal(packet.files.length,4)
  assert.match(packet.text,/CURRICULUM VITAE/i)
  assert.doesNotMatch(packet.text,/Sincerely,\s*$/i)
  assert.ok(!packet.warnings.some(s=>/extraction order/i.test(s)))
  for(const file of packet.files){
    const url=new URL(file.url,origin)
    assert.equal(url.origin,origin)
    const res=await fetch(url)
    assert.ok(res.ok && (await res.arrayBuffer()).byteLength>100)
  }
  await action('apply',{jobId,packetId:packet.id})
  run('runner.ts','--once')
  const read=async()=> (await action('state')).applications.filter(a=>a.job.id===jobId)
  const first=await read()
  assert.equal(first.length,1)
  assert.ok(first[0].receipt)
  run('runner.ts','--once')
  const second=await read()
  assert.equal((await action('state')).settings.live,false)
  assert.equal(second.length,1)
  assert.deepEqual(second[0].receipt,first[0].receipt)
  const external=(await action('state')).jobs.find(j=>j.company==='Pine Street')
  assert.ok(external)
  const handoff=await action('preview',{jobId:external.id})
  await action('settings',{settings:{...initial.settings,dailyCap:0}})
  await action('apply',{jobId:external.id,packetId:handoff.id})
  run('runner.ts','--once')
  run('runner.ts','--once')
  const afterHandoff=await action('state')
  const queued=afterHandoff.applications.find(a=>a.job.id===external.id)
  assert.equal(queued.status,'needs_handoff')
  assert.equal(queued.packet.id,handoff.id)
  assert.ok(!queued.receipt)
  assert.equal(afterHandoff.attention.filter(a=>a.url===external.url).length,1)
  const manual={...initial.jobs[0],id:'manual-1',company:'Elm Press',source:'manual'}
  await action('manual',{job:manual,status:'Applied',date:new Date().toISOString()})
  await action('correct',{id:manual.id,status:'interview'})
  const tracked=(await action('state')).applications.find(a=>a.id===manual.id)
  assert.ok(tracked.events.length>=2)
  assert.equal(tracked.status,'interview')
  await action('correct',{id:manual.id,status:'offer'})
  const history=await browser.newPage()
  history.setDefaultTimeout(6000)
  await history.goto(origin+'/applications')
  await history.getByText('Elm Press',{exact:false}).first().waitFor()
  const statuses=history.locator('select').filter({hasText:'All statuses'})
  const offer=await statuses.locator('option').filter({hasText:/^offer$/i}).getAttribute('value')
  await statuses.selectOption(offer)
  assert.ok(await history.getByText('Elm Press',{exact:false}).first().isVisible())
  assert.equal(await history.getByText('Willow Labs',{exact:false}).count(),0)
  await action('paste',{title:'Junior Software Engineer',company:'Acorn Labs',url:'https://example.org/jobs/5'})
  await history.goto(origin)
  await history.getByText('Acorn Labs',{exact:false}).first().waitFor()
  await history.getByRole('button',{name:/^Filters/}).click()
  await history.locator('label.check-chip').filter({hasText:/software/i}).click()
  await history.locator('label.check-chip').filter({hasText:/entry|new grad/i}).first().click()
  const response=history.waitForResponse(r=>r.url().endsWith('/api/board') && r.request().postDataJSON()?.action==='search')
  await history.getByRole('button',{name:'Apply filters'}).click()
  const result=await (await response).json()
  assert.ok(result.jobs.some(job=>job.company==='Acorn Labs'))
  assert.ok(result.filters.families.includes('software') && result.filters.levels.includes('entry'))
  await history.close()
  console.log('Dry run, poll stability, uploads, history, tab close and restart checks passed')
} finally {
  await browser?.close()
  await stop(worker)
  await stop(server)
}