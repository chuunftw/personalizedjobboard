import {openStore,put} from './core/store'
import {hooks} from './core/services'
import {tick} from './worker'

async function run(){
  const db=openStore()
  const heartbeat=()=>put(db,'runtime','heartbeat',Date.now())
  heartbeat()
  const timer=setInterval(heartbeat,10000)
  try {
    do {
      try { await tick(db,hooks(db)) }
      catch {
        console.error('Worker cycle failed. Check local configuration.')
        if(process.argv.includes('--once')) process.exitCode=1
      }
      if(process.argv.includes('--once')) break
      await new Promise(resolve=>setTimeout(resolve,10000))
    } while(true)
  } finally { clearInterval(timer); db.close() }
}
void run()