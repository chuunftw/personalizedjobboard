import {NextResponse} from 'next/server'
import {openStore} from '../../../core/store'
import {createAuthUrl,gmailStatus,readGmailConfigStatus} from '../../../worker/gmail'

export const dynamic='force-dynamic'

function isLoopbackHost(hostname:string):boolean{
 const h=hostname.trim().toLowerCase().replace(/^\[|\]$/g,'')
 return h==='127.0.0.1'||h==='localhost'||h==='::1'
}

function isLoopbackRequest(req:Request):boolean{
 try{
  const reqUrl=new URL(req.url)
  if(!isLoopbackHost(reqUrl.hostname)) return false
  const hostHeader=req.headers.get('host')
  if(hostHeader){
   const parsedHost=new URL(`http://${hostHeader}`)
   if(!isLoopbackHost(parsedHost.hostname)) return false
  }
  const origin=req.headers.get('origin')
  if(origin){
   const parsedOrigin=new URL(origin)
   if(!isLoopbackHost(parsedOrigin.hostname)) return false
  }
  return true
 }catch{
  return false
 }
}

export async function GET(req:Request){
 if(!isLoopbackRequest(req)){
  return NextResponse.json({error:'Gmail OAuth endpoint is restricted to loopback requests'},{status:403})
 }
 const url=new URL(req.url)
 const format=url.searchParams.get('format')
 const action=url.searchParams.get('action')
 const db=openStore()
 try{
  if(format==='json'||action==='status'){
   return NextResponse.json(gmailStatus(db))
  }
  const cfgStatus=readGmailConfigStatus()
  if(!cfgStatus.configured){
   return NextResponse.json(
    {error:`Gmail OAuth is not configured. Missing environment variables: ${cfgStatus.missing.join(', ')}`},
    {status:503},
   )
  }
  const {url:authUrl}=createAuthUrl(db)
  return NextResponse.redirect(authUrl,302)
 }catch(error){
  const message=error instanceof Error?error.message:'Unable to initialize Gmail OAuth'
  return NextResponse.json({error:message},{status:500})
 }finally{
  db.close()
 }
}
