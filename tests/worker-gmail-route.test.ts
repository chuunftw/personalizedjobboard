import {test} from 'node:test'
import assert from 'node:assert/strict'
import {randomBytes} from 'node:crypto'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

test('Next.js Gmail API routes fail closed without env, redirect when configured, and handle callbacks safely',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'job-board-gmail-route-'))
 const saved={
  BOARD_HOME:process.env.BOARD_HOME,
  GMAIL_CLIENT_ID:process.env.GMAIL_CLIENT_ID,
  GMAIL_CLIENT_SECRET:process.env.GMAIL_CLIENT_SECRET,
  GMAIL_REDIRECT_URI:process.env.GMAIL_REDIRECT_URI,
  GMAIL_EXPECTED_EMAIL:process.env.GMAIL_EXPECTED_EMAIL,
  GMAIL_TOKEN_KEY:process.env.GMAIL_TOKEN_KEY,
 }
 try{
  process.env.BOARD_HOME=dir
  delete process.env.GMAIL_CLIENT_ID
  delete process.env.GMAIL_CLIENT_SECRET
  delete process.env.GMAIL_REDIRECT_URI
  delete process.env.GMAIL_EXPECTED_EMAIL
  delete process.env.GMAIL_TOKEN_KEY

  // Import after BOARD_HOME is set so core/store uses temp directory.
  const {GET:gmailConnectGet}=await import('../app/api/gmail/route')
  const {GET:gmailCallbackGet}=await import('../app/api/gmail/callback/route')

  const statusResp=await gmailConnectGet(new Request('http://127.0.0.1:3000/api/gmail?format=json'))
  assert.equal(statusResp.status,200)
  const statusJson=await statusResp.json() as {configured:boolean;connected:boolean}
  assert.equal(statusJson.configured,false)
  assert.equal(statusJson.connected,false)

  const uncfgResp=await gmailConnectGet(new Request('http://127.0.0.1:3000/api/gmail'))
  assert.equal(uncfgResp.status,503)

  // With synthetic env vars, GET /api/gmail redirects to Google OAuth with gmail.readonly only.
  process.env.GMAIL_CLIENT_ID='synthetic-client.example'
  process.env.GMAIL_CLIENT_SECRET='synthetic-secret'
  process.env.GMAIL_REDIRECT_URI='http://127.0.0.1:3000/api/gmail/callback'
  process.env.GMAIL_EXPECTED_EMAIL='candidate@example.org'
  process.env.GMAIL_TOKEN_KEY=randomBytes(32).toString('hex')

  const redirectResp=await gmailConnectGet(new Request('http://127.0.0.1:3000/api/gmail'))
  assert.equal(redirectResp.status,302)
  const location=redirectResp.headers.get('location')||''
  const oauthUrl=new URL(location)
  assert.equal(oauthUrl.origin,'https://accounts.google.com')
  assert.equal(oauthUrl.searchParams.get('scope'),'https://www.googleapis.com/auth/gmail.readonly')
  assert.equal(oauthUrl.searchParams.get('code_challenge_method'),'S256')

  // Callback handles denial, missing params, and invalid state safely.
  const deniedResp=await gmailCallbackGet(new Request('http://127.0.0.1:3000/api/gmail/callback?error=access_denied',{
   headers:{accept:'application/json'},
  }))
  assert.equal(deniedResp.status,400)

  const missingResp=await gmailCallbackGet(new Request('http://127.0.0.1:3000/api/gmail/callback',{
   headers:{accept:'application/json'},
  }))
  assert.equal(missingResp.status,400)

  const badStateResp=await gmailCallbackGet(new Request('http://127.0.0.1:3000/api/gmail/callback?code=abc&state=invalid',{
   headers:{accept:'application/json',referer:'https://accounts.google.com/'},
  }))
  assert.equal(badStateResp.status,400)

  // Non-loopback host or Origin MUST be rejected with 403 on GET /api/gmail.
  const remoteHostResp=await gmailConnectGet(new Request('https://evil.example/api/gmail?format=json'))
  assert.equal(remoteHostResp.status,403)
  const badOriginResp=await gmailConnectGet(new Request('http://127.0.0.1:3000/api/gmail?format=json',{
   headers:{origin:'https://evil.example'},
  }))
  assert.equal(badOriginResp.status,403)
 }finally{
  for(const [k,v] of Object.entries(saved)){
   if(v!==undefined) process.env[k]=v
   else delete process.env[k]
  }
  rmSync(dir,{recursive:true,force:true})
 }
})
