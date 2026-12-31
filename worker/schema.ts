import type {DB} from '../core/store'

export function ensureWorkerSchema(db:DB):void{
 db.exec(`
  CREATE TABLE IF NOT EXISTS worker_attempts (
   id TEXT PRIMARY KEY,
   job_id TEXT NOT NULL,
   idempotency_key TEXT NOT NULL UNIQUE,
   status TEXT NOT NULL,
   attempt_no INTEGER NOT NULL,
   lease_owner TEXT NOT NULL,
   lease_expires_at TEXT NOT NULL,
   send_started_at TEXT,
   next_retry_at TEXT,
   receipt TEXT,
   error TEXT,
   created_at TEXT NOT NULL,
   updated_at TEXT NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_worker_attempts_job_active
   ON worker_attempts(job_id)
   WHERE status IN ('claimed','succeeded','uncertain');
  CREATE INDEX IF NOT EXISTS idx_worker_attempts_job_id
   ON worker_attempts(job_id);
  CREATE TABLE IF NOT EXISTS worker_meta (
   key TEXT PRIMARY KEY,
   value TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS worker_app_meta (
   app_id TEXT PRIMARY KEY,
   thread_ids TEXT NOT NULL,
   requisition_id TEXT,
   created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS worker_alert_dedup (
   alert_hash TEXT PRIMARY KEY,
   semantic_key TEXT,
   source TEXT NOT NULL,
   event TEXT NOT NULL,
   app_id TEXT,
   event_at TEXT NOT NULL,
   processed_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_worker_alert_dedup_semantic
   ON worker_alert_dedup(semantic_key);
  CREATE TABLE IF NOT EXISTS worker_attention_meta (
   attention_id TEXT PRIMARY KEY,
   kind TEXT NOT NULL,
   dedup_key TEXT UNIQUE,
   app_id TEXT,
   candidate_ids TEXT,
   proposed_value TEXT,
   created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS worker_pending_matches (
   attention_id TEXT PRIMARY KEY,
   alert_hash TEXT NOT NULL,
   source TEXT NOT NULL,
   event TEXT NOT NULL,
   event_at TEXT NOT NULL,
   due_at TEXT,
   thread_id TEXT,
   requisition_id TEXT,
   created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS gmail_oauth_states (
   state_hash TEXT PRIMARY KEY,
   verifier_enc TEXT NOT NULL,
   created_at TEXT NOT NULL,
   expires_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS gmail_auth (
   id TEXT PRIMARY KEY,
   connected INTEGER NOT NULL,
   expected_email_hash TEXT,
   email_hint TEXT,
   scope TEXT,
   tokens_enc TEXT,
   expires_at TEXT,
   last_sync TEXT,
   next_sync TEXT,
   last_error TEXT,
   updated_at TEXT NOT NULL
  );
 `)
}

export function withImmediateTx<T>(db:DB,fn:()=>T):T{
 db.exec('BEGIN IMMEDIATE')
 try{
  const result=fn()
  db.exec('COMMIT')
  return result
 }catch(error){
  try{db.exec('ROLLBACK')}catch{}
  throw error
 }
}

export function getMeta(db:DB,key:string):string|undefined{
 const row=db.prepare('SELECT value FROM worker_meta WHERE key=?').get(key)
 return row?String(row.value):undefined
}

export function setMeta(db:DB,key:string,value:string):void{
 db.prepare('INSERT OR REPLACE INTO worker_meta(key,value) VALUES(?,?)').run(key,value)
}

export function delMeta(db:DB,key:string):void{
 db.prepare('DELETE FROM worker_meta WHERE key=?').run(key)
}
