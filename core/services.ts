import {get,list,put,settings,type DB} from './store'
import type {Job, Alert} from './types'
import {scan,search} from '../discovery'
import {createModel} from '../providers'
import {draft} from '../documents'

export function hooks(db:DB){
  async function eligible(job:Job){
    const current=get<Job|null>(db,'jobs',job.id,null)
    if(!current || current.closed || current.url!==job.url) return false
    const result=await search(db,'',settings(db).filters,false,async()=>null)
    return result.jobs.some(j=>j.id===job.id)
  }
  return {
    eligible,
    draft:(job:Job)=>Promise.resolve(draft(db,job,createModel(db))),
    async scan(alerts:Alert[]){
      await scan(db,alerts)
      return (await search(db,'',settings(db).filters,false,createModel(db))).jobs
    },
    async alerts(alerts:Alert[]){
      if(alerts.length) await scan(db,alerts)
    }
  }
}