import {DatabaseSync} from 'node:sqlite'
import {mkdirSync} from 'node:fs'
import {homedir} from 'node:os'
import {join} from 'node:path'
import {defaults, type Settings} from './types'
export const home=process.env.BOARD_HOME || join(homedir(),'.personal-job-board')
export function openStore(path=join(home,'board.sqlite')){
 if(path!==':memory:') mkdirSync(home,{recursive:true})
 const db=new DatabaseSync(path)
 db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS records(bucket TEXT,id TEXT,value TEXT,PRIMARY KEY(bucket,id))')
 return db
}
export type DB=DatabaseSync
export function put(db:DB,bucket:string,id:string,value:unknown){
 db.prepare('INSERT OR REPLACE INTO records VALUES(?,?,?)').run(bucket,id,JSON.stringify(value))
}
export function get<T>(db:DB,bucket:string,id:string,fallback:T):T{
 const row=db.prepare('SELECT value FROM records WHERE bucket=? AND id=?').get(bucket,id)
 return row?JSON.parse(String(row.value)):fallback
}
export function list<T>(db:DB,bucket:string):T[]{
 return db.prepare('SELECT value FROM records WHERE bucket=?').all(bucket).map(r=>JSON.parse(String(r.value)))
}
export function settings(db:DB){return get<Settings>(db,'config','settings',defaults)}
