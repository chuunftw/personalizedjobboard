import {get,settings,type DB} from './store'
import type {Job, Alert} from './types'
import {scan,search,evaluateJob,fitScore} from '../discovery'
import {createModel} from '../providers'
import {draft,profile} from '../documents'

export function hooks(db:DB){
  async function eligible(job:Job){
    const current=get<Job|null>(db,'jobs',job.id,null)
    if(!current || current.closed || current.url!==job.url) return false
    const filters=settings(db).filters
    if(!evaluateJob(current,filters).passed) return false
    if(!filters.minScore) return true
    const fit=await fitScore(db,current,filters.query||'',filters)
    return fit.score>=filters.minScore
  }
  return {
    eligible,
    async draft(job:Job){
      if(!profile(db).facts.some(f=>f.verified && !f.conflict && f.text.trim()))
        throw Error('Verify profile facts before drafting.')
      return draft(db,job,createModel(db))
    },
    async scan(alerts:Alert[]){
      await scan(db,alerts)
      return (await search(db,'',settings(db).filters,false,createModel(db))).jobs
    },
    async alerts(alerts:Alert[]){
      if(alerts.length) await scan(db,alerts,{alertsOnly:true})
    }
  }
}