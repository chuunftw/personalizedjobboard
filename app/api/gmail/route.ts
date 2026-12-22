import {NextResponse} from 'next/server'
import {openStore} from '../../../core/store'
import {createAuthUrl,gmailStatus,readGmailConfigStatus} from '../../../worker/gmail'

export const dynamic='force-dynamic'

export async function GET(req:Request){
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
