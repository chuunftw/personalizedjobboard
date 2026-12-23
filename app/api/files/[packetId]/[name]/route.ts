import {local} from '../../../../../core/local'
import {openStore} from '../../../../../core/store'
import {download} from '../../../../../documents'

export async function GET(req:Request,ctx:{params:Promise<{packetId:string,name:string}>}){
  if(!local(req)) return new Response(null,{status:403})
  const {packetId,name}=await ctx.params
  if([packetId,name].some(v=>/[\\/:\x00-\x1f]/.test(v)||v==='.'||v==='..'))
    return new Response(null,{status:400})
  const db=openStore()
  try {
    const response=await download(db,packetId,name)
    response.headers.set('Cache-Control','no-store')
    response.headers.set('X-Content-Type-Options','nosniff')
    return response
  } catch {return new Response(null,{status:404})}
  finally {db.close()}
}