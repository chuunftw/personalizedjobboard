import {test} from 'node:test'
import assert from 'node:assert/strict'
import {openStore,list} from '../core/store'
import {dryRun,sample} from '../core/demo'
test('discovery to preview leaves no submissions',()=>{
 const db=openStore(':memory:')
 const packet=dryRun(db)
 assert.deepEqual(list(db,'jobs'),[sample])
 assert.equal(packet.jobId,sample.id)
 assert.match(packet.text,/TypeScript/)
 assert.deepEqual(list(db,'applications'),[])
 db.close()
})
