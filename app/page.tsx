import {sample,dryRun} from '../core/demo'
import {openStore} from '../core/store'
export const dynamic='force-dynamic'
export default function Page(){
 const db=openStore(':memory:')
 const packet=dryRun(db)
 db.close()
 return <main><h1>Find jobs</h1><h2>{sample.company}</h2><p>{sample.description}</p><h3>Application preview · Dry run</h3><pre>{packet.text}</pre></main>
}
