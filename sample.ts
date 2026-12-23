import {sample,exampleProfile} from './core/demo'
import {openStore,put} from './core/store'
import type {Job} from './core/types'

if (!process.env.BOARD_HOME) throw Error('Choose a fresh BOARD_HOME for sample data.')
const db=openStore()
if (db.prepare('SELECT 1 FROM records LIMIT 1').get()) throw Error('Choose an empty sample directory.')
const jobs:Job[]=[
  sample,
  {...sample,id:'demo-2',title:'Platform engineering intern',company:'Cedar Works',mode:'Hybrid',
    description:'Maintain developer tools and write integration tests in TypeScript.',pay:31,url:'https://example.org/jobs/2'},
  {...sample,id:'demo-3',title:'Data analyst',company:'Brook Science',location:'Boston',mode:'On-site',
    description:undefined,pay:undefined,period:undefined,currency:undefined,term:undefined,url:'https://example.org/jobs/3'}
]
for(const job of jobs) put(db,'jobs',job.id,{...job,posted:new Date().toISOString()})
put(db,'profile','current',exampleProfile)
db.close()