import {NextResponse} from 'next/server'
import {openStore} from '../../../../core/store'
import {handleCallback} from '../../../../worker/gmail'

export const dynamic='force-dynamic'

function wantsJson(req:Request):boolean{
 const accept=req.headers.get('accept')||''
 const url=new URL(req.url)
 return url.searchParams.get('format')==='json'||accept.includes('application/json')
}

function redirectStatus(req:Request,status:'connected'|'error',reason?:string):NextResponse{
 const target=new URL('/',req.url)
 target.searchParams.set('gmail',status)
 if(reason) target.searchParams.set('reason',reason.slice(0,80))
 return NextResponse.redirect(target.toString(),302)
}

export async function GET(req:Request){
 const url=new URL(req.url)
 const oauthError=url.searchParams.get('error')
 if(oauthError){
  const safeReason=oauthError.replace(/[^a-zA-Z0-9_-]/g,'').slice(0,48)||'oauth_error'
  if(wantsJson(req)){
   return NextResponse.json({error:`Gmail OAuth cancelled or failed: ${safeReason}`},{status:400})
  }
  return redirectStatus(req,'error',safeReason)
 }

 const code=url.searchParams.get('code')||''
 const state=url.searchParams.get('state')||''
 if(!code||!state){
  if(wantsJson(req)){
   return NextResponse.json({error:'Missing OAuth code or state parameter'},{status:400})
  }
  return redirectStatus(req,'error','missing_params')
 }

 const db=openStore()
 try{
  const status=await handleCallback(db,{code,state})
  if(wantsJson(req)){
   return NextResponse.json(status)
  }
  return redirectStatus(req,'connected')
 }catch(error){
  const message=error instanceof Error?error.message:'Gmail OAuth callback failed'
  const safeReason=message.toLowerCase().includes('expected_email')
   ?'email_mismatch'
   :message.toLowerCase().includes('scope')
    ?'invalid_scope'
    :message.toLowerCase().includes('state')
     ?'invalid_state'
     :'callback_failed'
  if(wantsJson(req)){
   return NextResponse.json({error:message},{status:400})
  }
  return redirectStatus(req,'error',safeReason)
 }finally{
  db.close()
 }
}
