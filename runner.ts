import {openStore} from './core/store'
import {hooks} from './core/services'
import {tick} from './worker'

async function run(){
  const db=openStore()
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
  } finally { db.close() }
}
void run()