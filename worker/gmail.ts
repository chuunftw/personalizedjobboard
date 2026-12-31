import {settings,type DB} from '../core/store'
import type {Alert} from '../core/types'
import {
 decryptSecret,
 encryptSecret,
 maskEmail,
 parseTokenKey,
 pkceChallenge,
 randomToken,
 safeEqualHex,
 sha256Hex,
} from './crypto'
import {ensureWorkerSchema,withImmediateTx} from './schema'

export const GMAIL_READONLY_SCOPE='https://www.googleapis.com/auth/gmail.readonly'
const GOOGLE_AUTH_URL='https://accounts.google.com/o/oauth2/v2/auth'
const GOOGLE_TOKEN_URL='https://oauth2.googleapis.com/token'
const GMAIL_API_BASE='https://gmail.googleapis.com/gmail/v1/users/me'
const OAUTH_STATE_TTL_MS=10*60*1000
const MIN_LOOKBACK_DAYS=1
const MAX_LOOKBACK_DAYS=90
const MAX_FETCH_MESSAGES=500
const MAX_FETCH_PAGES=20
const LIST_PAGE_SIZE=100
const DEFAULT_GMAIL_TIMEOUT_MS=15_000
const AUTH_ROW_ID='primary'

export type GmailConfig={
 clientId:string
 clientSecret:string
 redirectUri:string
 expectedEmail:string
 tokenKey:Buffer
 defaultLabel:string
 defaultLookbackDays:number
}

export type StoredTokens={
 accessToken:string
 refreshToken?:string
 expiresAt:string
 scope:string
}

export type GmailStatus={
 configured:boolean
 connected:boolean
 mode:'oauth'|'synthetic'
 scope?:string
 expectedEmailConfigured:boolean
 account?:string
 label:string
 lookbackDays:number
 lastSync?:string
 nextSync?:string
 lastError?:string
}

export type GmailFetchDeps={
 fetchImpl?:typeof fetch
 now?:()=>Date
 env?:NodeJS.ProcessEnv
 timeoutMs?:number
}

async function fetchWithTimeout(
 fetchFn:typeof fetch,
 input:string,
 init:RequestInit,
 timeoutMs:number,
):Promise<Response>{
 const controller=new AbortController()
 const timer=setTimeout(()=>controller.abort(new Error(`Gmail request timed out after ${timeoutMs}ms`)),timeoutMs)
 try{
  return await fetchFn(input,{...init,signal:controller.signal})
 }catch(error){
  if(controller.signal.aborted){
   throw new Error(`Gmail request timed out after ${timeoutMs}ms`)
  }
  throw error
 }finally{
  clearTimeout(timer)
 }
}

export type GmailClient={
 fetchAlerts:(input:{label:string;lookbackDays:number;since?:string})=>Promise<Alert[]>
}

function clampLookbackDays(raw:number|string|undefined,fallback=7):number{
 const n=typeof raw==='string'?Number(raw):raw
 if(typeof n!=='number'||!Number.isFinite(n)) return fallback
 return Math.min(MAX_LOOKBACK_DAYS,Math.max(MIN_LOOKBACK_DAYS,Math.floor(n)))
}

export function sanitizeLabel(raw:string|undefined):string{
 if(!raw) return ''
 return raw.trim().replace(/[^a-zA-Z0-9 _\-\/]/g,'').slice(0,64)
}

export function readGmailConfigStatus(env:NodeJS.ProcessEnv=process.env):{configured:boolean;missing:string[];expectedEmailConfigured:boolean}{
 const missing:string[]=[]
 if(!env.GMAIL_CLIENT_ID?.trim()) missing.push('GMAIL_CLIENT_ID')
 if(!env.GMAIL_CLIENT_SECRET?.trim()) missing.push('GMAIL_CLIENT_SECRET')
 if(!env.GMAIL_REDIRECT_URI?.trim()) missing.push('GMAIL_REDIRECT_URI')
 if(!env.GMAIL_EXPECTED_EMAIL?.trim()) missing.push('GMAIL_EXPECTED_EMAIL')
 try{
  parseTokenKey(env.GMAIL_TOKEN_KEY)
 }catch{
  missing.push('GMAIL_TOKEN_KEY')
 }
 return {
  configured:missing.length===0,
  missing,
  expectedEmailConfigured:Boolean(env.GMAIL_EXPECTED_EMAIL?.trim()),
 }
}

export function gmailConfig(env:NodeJS.ProcessEnv=process.env):GmailConfig{
 const status=readGmailConfigStatus(env)
 if(!status.configured){
  throw new Error(`Gmail OAuth is not configured: missing ${status.missing.join(', ')}`)
 }
 return {
  clientId:env.GMAIL_CLIENT_ID!.trim(),
  clientSecret:env.GMAIL_CLIENT_SECRET!.trim(),
  redirectUri:env.GMAIL_REDIRECT_URI!.trim(),
  expectedEmail:env.GMAIL_EXPECTED_EMAIL!.trim().toLowerCase(),
  tokenKey:parseTokenKey(env.GMAIL_TOKEN_KEY),
  defaultLabel:sanitizeLabel(env.GMAIL_LABEL),
  defaultLookbackDays:clampLookbackDays(env.GMAIL_LOOKBACK_DAYS,7),
 }
}

export function buildGmailQuery(label:string,lookbackDays:number,nowMs:number,sinceIso?:string):string{
 const cleanLabel=sanitizeLabel(label)
 if(!cleanLabel){
  throw new Error('Gmail sync requires a nonempty configured label; mailbox-wide sync is disabled')
 }
 const boundedDays=clampLookbackDays(lookbackDays,7)
 const lookbackFloorMs=nowMs-boundedDays*86_400_000
 let afterMs=lookbackFloorMs
 if(sinceIso){
  const sinceMs=new Date(sinceIso).getTime()
  if(!Number.isNaN(sinceMs)&&sinceMs>lookbackFloorMs){
   // Overlap by 1 hour to avoid missing delayed delivery across sync boundaries.
   afterMs=Math.max(lookbackFloorMs,sinceMs-3_600_000)
  }
 }
 const afterEpoch=Math.floor(afterMs/1000)
 const parts:string[]=[
  cleanLabel.includes(' ')?`label:"${cleanLabel}"`:`label:${cleanLabel}`,
  `after:${afterEpoch}`,
 ]
 return parts.join(' ')
}

export function hasOnlyReadonlyGmailScope(scopeString:string):boolean{
 const scopes=scopeString.trim().split(/\s+/).filter(Boolean)
 return scopes.length>0&&scopes.every(s=>s===GMAIL_READONLY_SCOPE)
}

export function createAuthUrl(db:DB,opts?:{env?:NodeJS.ProcessEnv;now?:()=>Date}):{url:string;expiresAt:string}{
 ensureWorkerSchema(db)
 const cfg=gmailConfig(opts?.env)
 const nowMs=(opts?.now?opts.now():new Date()).getTime()
 const state=randomToken(24)
 const verifier=randomToken(32)
 const challenge=pkceChallenge(verifier)
 const stateHash=sha256Hex(state)
 const createdAt=new Date(nowMs).toISOString()
 const expiresAt=new Date(nowMs+OAUTH_STATE_TTL_MS).toISOString()
 const verifierEnc=encryptSecret(verifier,cfg.tokenKey)

 withImmediateTx(db,()=>{
  db.prepare('DELETE FROM gmail_oauth_states WHERE expires_at < ?').run(createdAt)
  db.prepare('INSERT INTO gmail_oauth_states(state_hash,verifier_enc,created_at,expires_at) VALUES(?,?,?,?)')
   .run(stateHash,verifierEnc,createdAt,expiresAt)
 })

 const url=new URL(GOOGLE_AUTH_URL)
 url.searchParams.set('client_id',cfg.clientId)
 url.searchParams.set('redirect_uri',cfg.redirectUri)
 url.searchParams.set('response_type','code')
 url.searchParams.set('scope',GMAIL_READONLY_SCOPE)
 url.searchParams.set('access_type','offline')
 url.searchParams.set('prompt','consent')
 url.searchParams.set('state',state)
 url.searchParams.set('code_challenge',challenge)
 url.searchParams.set('code_challenge_method','S256')
 url.searchParams.set('login_hint',cfg.expectedEmail)
 return {url:url.toString(),expiresAt}
}

export async function handleCallback(
 db:DB,
 input:{code:string;state:string},
 deps:GmailFetchDeps={},
):Promise<GmailStatus>{
 ensureWorkerSchema(db)
 const cfg=gmailConfig(deps.env)
 const fetchFn=deps.fetchImpl??globalThis.fetch
 const timeoutMs=deps.timeoutMs??DEFAULT_GMAIL_TIMEOUT_MS
 const now=(deps.now?deps.now():new Date())
 const nowIso=now.toISOString()

 if(!input.code?.trim()||!input.state?.trim()){
  throw new Error('Missing OAuth code or state parameter')
 }

 const stateHash=sha256Hex(input.state.trim())
 const verifierEnc=withImmediateTx(db,()=>{
  const rows=db.prepare('SELECT state_hash,verifier_enc,expires_at FROM gmail_oauth_states').all()
  const matched=rows.find(r=>safeEqualHex(String(r.state_hash),stateHash))
  if(!matched) return undefined
  db.prepare('DELETE FROM gmail_oauth_states WHERE state_hash=?').run(String(matched.state_hash))
  if(String(matched.expires_at)<nowIso) return 'EXPIRED'
  return String(matched.verifier_enc)
 })

 if(!verifierEnc) throw new Error('Invalid OAuth state parameter')
 if(verifierEnc==='EXPIRED') throw new Error('OAuth state parameter has expired')
 const verifier=decryptSecret(verifierEnc,cfg.tokenKey)

 // Exchange authorization code for tokens
 const tokenResp=await fetchWithTimeout(fetchFn,GOOGLE_TOKEN_URL,{
  method:'POST',
  headers:{'content-type':'application/x-www-form-urlencoded'},
  body:new URLSearchParams({
   client_id:cfg.clientId,
   client_secret:cfg.clientSecret,
   code:input.code.trim(),
   code_verifier:verifier,
   grant_type:'authorization_code',
   redirect_uri:cfg.redirectUri,
  }),
 },timeoutMs)
 if(!tokenResp.ok){
  throw new Error(`Gmail token exchange failed (HTTP ${tokenResp.status})`)
 }
 const tokenJson=await tokenResp.json() as {
  access_token?:string
  refresh_token?:string
  expires_in?:number
  scope?:string
 }
 if(!tokenJson.access_token){
  throw new Error('Gmail token response missing access token')
 }
 const grantedScope=tokenJson.scope||''
 if(!hasOnlyReadonlyGmailScope(grantedScope)){
  throw new Error('Granted OAuth scope must be strictly gmail.readonly')
 }

 // Verify connected account matches GMAIL_EXPECTED_EMAIL (fail closed)
 const profileResp=await fetchWithTimeout(fetchFn,`${GMAIL_API_BASE}/profile`,{
  headers:{authorization:`Bearer ${tokenJson.access_token}`},
 },timeoutMs)
 if(!profileResp.ok){
  throw new Error(`Gmail profile verification failed (HTTP ${profileResp.status})`)
 }
 const profileJson=await profileResp.json() as {emailAddress?:string}
 const actualEmail=(profileJson.emailAddress||'').trim().toLowerCase()
 if(!actualEmail||actualEmail!==cfg.expectedEmail){
  throw new Error('Connected Gmail account does not match GMAIL_EXPECTED_EMAIL')
 }

 const expiresInSec=typeof tokenJson.expires_in==='number'&&tokenJson.expires_in>0?tokenJson.expires_in:3600
 const expiresAt=new Date(now.getTime()+expiresInSec*1000).toISOString()
 const tokens:StoredTokens={
  accessToken:tokenJson.access_token,
  ...(tokenJson.refresh_token?{refreshToken:tokenJson.refresh_token}:{}),
  expiresAt,
  scope:GMAIL_READONLY_SCOPE,
 }
 const encrypted=encryptSecret(JSON.stringify(tokens),cfg.tokenKey)
 const expectedHash=sha256Hex(cfg.expectedEmail)
 const emailHint=maskEmail(cfg.expectedEmail)

 withImmediateTx(db,()=>{
  db.prepare(`
   INSERT OR REPLACE INTO gmail_auth(id,connected,expected_email_hash,email_hint,scope,tokens_enc,expires_at,last_sync,next_sync,last_error,updated_at)
   VALUES(?,1,?,?,?,?,?,NULL,?,?,?)
  `).run(AUTH_ROW_ID,expectedHash,emailHint,GMAIL_READONLY_SCOPE,encrypted,expiresAt,nowIso,null,nowIso)
 })

 return gmailStatus(db,deps.env)
}

export function disconnectGmail(db:DB,env:NodeJS.ProcessEnv=process.env):GmailStatus{
 ensureWorkerSchema(db)
 const nowIso=new Date().toISOString()
 withImmediateTx(db,()=>{
  db.prepare('DELETE FROM gmail_oauth_states').run()
  db.prepare('DELETE FROM gmail_auth WHERE id=?').run(AUTH_ROW_ID)
  db.prepare(`
   INSERT INTO gmail_auth(id,connected,expected_email_hash,email_hint,scope,tokens_enc,expires_at,last_sync,next_sync,last_error,updated_at)
   VALUES(?,0,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,?)
  `).run(AUTH_ROW_ID,nowIso)
 })
 return gmailStatus(db,env)
}

export function gmailStatus(db:DB,env:NodeJS.ProcessEnv=process.env):GmailStatus{
 ensureWorkerSchema(db)
 const cfgStatus=readGmailConfigStatus(env)
 const s=settings(db)
 const label=sanitizeLabel(s.label)||sanitizeLabel(env.GMAIL_LABEL)
 const lookbackDays=clampLookbackDays(s.lookbackDays,clampLookbackDays(env.GMAIL_LOOKBACK_DAYS,7))
 const row=db.prepare('SELECT connected,email_hint,scope,last_sync,next_sync,last_error FROM gmail_auth WHERE id=?').get(AUTH_ROW_ID)
 const connected=Boolean(row&&Number(row.connected)===1)
 return {
  configured:cfgStatus.configured,
  connected,
  mode:connected?'oauth':'synthetic',
  ...(row?.scope?{scope:String(row.scope)}:{}),
  expectedEmailConfigured:cfgStatus.expectedEmailConfigured,
  ...(connected&&row?.email_hint?{account:String(row.email_hint)}:{}),
  label,
  lookbackDays,
  ...(row?.last_sync?{lastSync:String(row.last_sync)}:{}),
  ...(row?.next_sync?{nextSync:String(row.next_sync)}:{}),
  ...(row?.last_error?{lastError:String(row.last_error)}:{}),
 }
}

export function recordGmailSyncResult(db:DB,input:{lastSync?:string;nextSync:string;lastError?:string}):void{
 ensureWorkerSchema(db)
 const nowIso=new Date().toISOString()
 withImmediateTx(db,()=>{
  const row=db.prepare('SELECT id FROM gmail_auth WHERE id=?').get(AUTH_ROW_ID)
  if(!row){
   db.prepare(`
    INSERT INTO gmail_auth(id,connected,expected_email_hash,email_hint,scope,tokens_enc,expires_at,last_sync,next_sync,last_error,updated_at)
    VALUES(?,0,NULL,NULL,NULL,NULL,NULL,?,?,?,?)
   `).run(AUTH_ROW_ID,input.lastSync??null,input.nextSync,input.lastError??null,nowIso)
  }else{
   db.prepare('UPDATE gmail_auth SET last_sync=COALESCE(?,last_sync),next_sync=?,last_error=?,updated_at=? WHERE id=?')
    .run(input.lastSync??null,input.nextSync,input.lastError??null,nowIso,AUTH_ROW_ID)
  }
 })
}

type GmailMessagePayload={
 mimeType?:string
 headers?:{name:string;value:string}[]
 body?:{data?:string}
 parts?:GmailMessagePayload[]
}

type GmailMessageResponse={
 id:string
 threadId?:string
 internalDate?:string
 payload?:GmailMessagePayload
}

function decodeBase64Url(data:string):string{
 return Buffer.from(data,'base64url').toString('utf8')
}

function stripHtml(html:string):string{
 return html
  .replace(/<style[\s\S]*?<\/style>/gi,' ')
  .replace(/<script[\s\S]*?<\/script>/gi,' ')
  .replace(/\s+/g,' ')
  .replace(/<a\b[^>]*href=["'](https?:\/\/[^"'<>]+)["'][^>]*>([\s\S]*?)<\/a>/gi,(_m,href:string,inner:string)=>{
   const text=inner.replace(/<[^>]+>/g,' ').replace(/\s+/g,' ').trim()
   const cleanHref=href.replace(/&amp;/gi,'&').trim()
   // Discovery reads one link per line and looks for the employer on the next line.
   if(!text||text.includes(cleanHref)) return `\n${text||cleanHref}\n`
   return `\n${text} (${cleanHref})\n`
  })
  .replace(/<\/(?:p|div|li|tr)>|<br\s*\/?>/gi,'\n')
  .replace(/<[^>]+>/g,' ')
  .replace(/&amp;/gi,'&')
  .replace(/ +/g,' ')
  .trim()
}

function collectBodyParts(payload:GmailMessagePayload|undefined,out:{plain:string[];html:string[]}):void{
 if(!payload) return
 if(payload.mimeType==='text/plain'&&payload.body?.data){
  out.plain.push(decodeBase64Url(payload.body.data))
 }else if(payload.mimeType==='text/html'&&payload.body?.data){
  out.html.push(stripHtml(decodeBase64Url(payload.body.data)))
 }
 if(payload.parts){
  for(const part of payload.parts){
   collectBodyParts(part,out)
  }
 }
}

function extractUrls(text:string):Set<string>{
 const urls=new Set<string>()
 const matches=text.match(/https?:\/\/[^\s)>"'<]+/gi)||[]
 for(const m of matches) urls.add(m.replace(/[.,;]+$/,''))
 return urls
}

function extractBody(payload?:GmailMessagePayload):string{
 if(!payload) return ''
 const out={plain:[] as string[],html:[] as string[]}
 collectBodyParts(payload,out)
 const plain=out.plain.join('\n').trim()
 const html=out.html.join('\n').trim()
 if(plain&&html){
  const plainUrls=extractUrls(plain)
  const htmlUrls=extractUrls(html)
  for(const u of htmlUrls){
   if(!plainUrls.has(u)) return `${plain}\n${html}`
  }
  return plain
 }
 if(html) return html
 if(plain) return plain
 if(payload.body?.data) return decodeBase64Url(payload.body.data)
 return ''
}

function headerValue(payload:GmailMessagePayload|undefined,name:string):string{
 const target=name.toLowerCase()
 const hit=payload?.headers?.find(h=>h.name.toLowerCase()===target)
 return hit?.value||''
}

export function createOAuthGmailClient(db:DB,deps:GmailFetchDeps={}):GmailClient|null{
 ensureWorkerSchema(db)
 const row=db.prepare('SELECT connected,expected_email_hash,tokens_enc,expires_at,scope FROM gmail_auth WHERE id=?').get(AUTH_ROW_ID)
 if(!row||Number(row.connected)!==1||!row.tokens_enc) return null
 const cfg=gmailConfig(deps.env)
 if(!row.expected_email_hash||!safeEqualHex(String(row.expected_email_hash),sha256Hex(cfg.expectedEmail))){
  throw new Error('Stored Gmail account hash does not match GMAIL_EXPECTED_EMAIL')
 }
 if(!hasOnlyReadonlyGmailScope(String(row.scope||''))){
  throw new Error('Stored Gmail OAuth scope is not strictly gmail.readonly')
 }

 const fetchFn=deps.fetchImpl??globalThis.fetch
 const timeoutMs=deps.timeoutMs??DEFAULT_GMAIL_TIMEOUT_MS
 const nowFn=deps.now??(()=>new Date())

 async function getAccessToken():Promise<string>{
  const freshRow=db.prepare('SELECT tokens_enc FROM gmail_auth WHERE id=? AND connected=1').get(AUTH_ROW_ID)
  if(!freshRow?.tokens_enc) throw new Error('Gmail is disconnected')
  const priorEnc=String(freshRow.tokens_enc)
  const tokens=JSON.parse(decryptSecret(priorEnc,cfg.tokenKey)) as StoredTokens
  const expMs=new Date(tokens.expiresAt).getTime()
  const nowMs=nowFn().getTime()
  if(!Number.isNaN(expMs)&&expMs>nowMs+60_000){
   return tokens.accessToken
  }
  if(!tokens.refreshToken){
   throw new Error('Gmail access token expired and no refresh token is available')
  }
  const resp=await fetchWithTimeout(fetchFn,GOOGLE_TOKEN_URL,{
   method:'POST',
   headers:{'content-type':'application/x-www-form-urlencoded'},
   body:new URLSearchParams({
    client_id:cfg.clientId,
    client_secret:cfg.clientSecret,
    refresh_token:tokens.refreshToken,
    grant_type:'refresh_token',
   }),
  },timeoutMs)
  if(!resp.ok){
   throw new Error(`Gmail token refresh failed (HTTP ${resp.status})`)
  }
  const json=await resp.json() as {access_token?:string;expires_in?:number;scope?:string}
  if(!json.access_token) throw new Error('Gmail refresh response missing access token')
  if(json.scope!==undefined&&!hasOnlyReadonlyGmailScope(json.scope)){
   throw new Error('Refreshed OAuth scope is not strictly gmail.readonly')
  }
  const expiresAt=new Date(nowMs+(json.expires_in??3600)*1000).toISOString()
  const updated:StoredTokens={
   accessToken:json.access_token,
   refreshToken:tokens.refreshToken,
   expiresAt,
   scope:GMAIL_READONLY_SCOPE,
  }
  const enc=encryptSecret(JSON.stringify(updated),cfg.tokenKey)
  const upd=db.prepare('UPDATE gmail_auth SET tokens_enc=?,expires_at=?,updated_at=? WHERE id=? AND connected=1 AND tokens_enc=?')
   .run(enc,expiresAt,new Date(nowMs).toISOString(),AUTH_ROW_ID,priorEnc)
  if(Number(upd.changes)!==1){
   throw new Error('Gmail was disconnected or tokens changed during refresh')
  }
  return updated.accessToken
 }

 return {
  async fetchAlerts({label,lookbackDays,since}):Promise<Alert[]>{
   const cleanLabel=sanitizeLabel(label)
   if(!cleanLabel){
    throw new Error('Gmail sync requires a nonempty configured label; mailbox-wide sync is disabled')
   }
   const q=buildGmailQuery(cleanLabel,lookbackDays,nowFn().getTime(),since)
   const accessToken=await getAccessToken()

   const ids:{id:string;threadId?:string}[]=[]
   const seenIds=new Set<string>()
   let pageToken:string|undefined
   let incomplete=false
   for(let page=0;page<MAX_FETCH_PAGES;page++){
    const remaining=MAX_FETCH_MESSAGES-ids.length
    if(remaining<=0){
     incomplete=true
     break
    }
    const listUrl=new URL(`${GMAIL_API_BASE}/messages`)
    listUrl.searchParams.set('q',q)
    listUrl.searchParams.set('maxResults',String(Math.min(LIST_PAGE_SIZE,remaining)))
    if(pageToken) listUrl.searchParams.set('pageToken',pageToken)

    const listResp=await fetchWithTimeout(fetchFn,listUrl.toString(),{
     headers:{authorization:`Bearer ${accessToken}`},
    },timeoutMs)
    if(!listResp.ok){
     throw new Error(`Gmail list messages failed (HTTP ${listResp.status})`)
    }
    const listJson=await listResp.json() as {messages?:{id:string;threadId?:string}[];nextPageToken?:string}
    let truncatedInPage=false
    for(const ref of listJson.messages||[]){
     if(!ref?.id||seenIds.has(ref.id)) continue
     if(ids.length>=MAX_FETCH_MESSAGES){
      truncatedInPage=true
      break
     }
     seenIds.add(ref.id)
     ids.push(ref)
    }
    if(truncatedInPage){
     incomplete=true
     break
    }
    if(!listJson.nextPageToken) break
    if(page===MAX_FETCH_PAGES-1){
     incomplete=true
     break
    }
    pageToken=listJson.nextPageToken
   }
   if(incomplete){
    throw new Error(`Gmail sync incomplete: exceeded safe limit (${MAX_FETCH_PAGES} pages / ${MAX_FETCH_MESSAGES} messages); cursor was not advanced`)
   }

   const alerts:Alert[]=[]
   for(const ref of ids){
    const msgResp=await fetchWithTimeout(fetchFn,`${GMAIL_API_BASE}/messages/${encodeURIComponent(ref.id)}?format=full`,{
     headers:{authorization:`Bearer ${accessToken}`},
    },timeoutMs)
    if(msgResp.status===404) continue
    if(!msgResp.ok){
     throw new Error(`Gmail get message failed (HTTP ${msgResp.status})`)
    }
    const msg=await msgResp.json() as GmailMessageResponse
    const internalMs=msg.internalDate?Number(msg.internalDate):NaN
    const date=Number.isFinite(internalMs)?new Date(internalMs).toISOString():nowFn().toISOString()
    alerts.push({
     id:msg.id,
     threadId:msg.threadId||ref.threadId,
     subject:headerValue(msg.payload,'Subject'),
     from:headerValue(msg.payload,'From'),
     body:extractBody(msg.payload),
     date,
    })
   }
   return alerts
  },
 }
}

export function getRawEncryptedTokenForTest(db:DB):string|undefined{
 ensureWorkerSchema(db)
 const row=db.prepare('SELECT tokens_enc FROM gmail_auth WHERE id=?').get(AUTH_ROW_ID)
 return row?.tokens_enc?String(row.tokens_enc):undefined
}
