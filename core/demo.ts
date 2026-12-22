import {get,put,type DB} from './store'
import type {Job,Packet,Profile} from './types'
export const sample:Job={id:'demo-1',title:'Software engineering intern',company:'Willow Labs',location:'New York',mode:'Remote',term:'Summer 2027',pay:35,currency:'USD',period:'hour',source:'fixture',url:'https://example.org/jobs/1',description:'Build TypeScript tools for our design team and test them with engineers.'}
export const exampleProfile:Profile={files:[],answers:{},facts:[{id:'f1',text:'Built a TypeScript library for student projects.',source:'Example notes',verified:true}]}
export function dryRun(db:DB):Packet{
 put(db,'jobs',sample.id,sample)
 const job=get<Job>(db,'jobs',sample.id,sample)
 const facts=exampleProfile.facts.filter(f=>f.verified)
 return {id:'preview',jobId:job.id,text:[job.title,...facts.map(f=>f.text)].join('\n'),factIds:facts.map(f=>f.id),files:[],answers:{},warnings:[]}
}
