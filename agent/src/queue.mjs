import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
export const retryDelay=(attempt)=>Math.min(30*60*1000,5000*2**Math.max(0,attempt-1))
export class PersistentQueue {
  constructor(path){
    this.db=new DatabaseSync(path)
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY,orthanc_id TEXT UNIQUE NOT NULL,state TEXT NOT NULL DEFAULT 'PENDING',
        path TEXT,sha256 TEXT,size_bytes INTEGER,upload_id TEXT,attempts INTEGER NOT NULL DEFAULT 0,next_attempt_at INTEGER NOT NULL DEFAULT 0,
        error_code TEXT,delivered_at INTEGER);
      CREATE TABLE IF NOT EXISTS checkpoints (id INTEGER PRIMARY KEY CHECK(id=1),sequence INTEGER NOT NULL);
      INSERT OR IGNORE INTO checkpoints VALUES(1,0);
      CREATE TABLE IF NOT EXISTS folder_entries (path TEXT PRIMARY KEY,fingerprint TEXT NOT NULL,observed_at INTEGER NOT NULL,processed INTEGER NOT NULL DEFAULT 0);`)
    const columns=this.db.prepare('PRAGMA table_info(jobs)').all().map(c=>c.name)
    if(!columns.includes('delivery_id'))this.db.exec('ALTER TABLE jobs ADD COLUMN delivery_id TEXT; ALTER TABLE jobs ADD COLUMN delivery_total INTEGER;')
  }
  get sequence(){return this.db.prepare('SELECT sequence FROM checkpoints WHERE id=1').get().sequence}
  observeFile(path,fingerprint,now){
    const existing=this.db.prepare('SELECT * FROM folder_entries WHERE path=?').get(path)
    if(existing?.fingerprint===fingerprint)return existing
    this.db.prepare('INSERT INTO folder_entries(path,fingerprint,observed_at) VALUES(?,?,?) ON CONFLICT(path) DO UPDATE SET fingerprint=excluded.fingerprint,observed_at=excluded.observed_at,processed=0').run(path,fingerprint,now)
    return {observed_at:now,processed:0}
  }
  enqueueFile(path,fingerprint,job){
    return this.enqueueFiles(path,fingerprint,[job])
  }
  enqueueFiles(path,fingerprint,jobs){
    this.db.exec('BEGIN IMMEDIATE')
    try{
      const insert=this.db.prepare('INSERT OR IGNORE INTO jobs(id,orthanc_id,path,sha256,size_bytes) VALUES(?,?,?,?,?)')
      for(const job of jobs)insert.run(job.id,'folder:'+job.sha256,job.path,job.sha256,job.size_bytes)
      this.db.prepare('UPDATE folder_entries SET processed=1 WHERE path=? AND fingerprint=?').run(path,fingerprint)
      this.db.exec('COMMIT')
    }catch(error){this.db.exec('ROLLBACK');throw error}
  }
  ignoreFile(path,fingerprint){this.db.prepare('UPDATE folder_entries SET processed=1 WHERE path=? AND fingerprint=?').run(path,fingerprint)}
  checkpoint(sequence,jobs){
    this.db.exec('BEGIN IMMEDIATE')
    try{
      const insert=this.db.prepare('INSERT OR IGNORE INTO jobs(id,orthanc_id) VALUES(?,?)')
      for(const job of jobs)insert.run(job.id,job.orthancId)
      this.db.prepare('UPDATE checkpoints SET sequence=? WHERE id=1').run(sequence);this.db.exec('COMMIT')
    }catch(error){this.db.exec('ROLLBACK');throw error}
  }
  get(id){return this.db.prepare('SELECT * FROM jobs WHERE id=?').get(id)}
  next(excluded=[],checkCloud=false){
    const cloud=checkCloud?" OR (state='FAILED' AND upload_id IS NOT NULL AND (error_code='CLOUD_REVIEW_REQUIRED' OR error_code GLOB 'CLOUD_QUARANTINED*'))":""
    return this.db.prepare(`SELECT * FROM jobs WHERE (state NOT IN ('DELIVERED','FAILED')${cloud}) AND next_attempt_at<=?
      ${excluded.length?'AND id NOT IN ('+excluded.map(()=>'?').join(',')+')':''}
      ORDER BY CASE WHEN state IN ('PENDING','UPLOADING') THEN 0 WHEN state='FAILED' THEN 2 ELSE 1 END,rowid LIMIT 1`).get(Date.now(),...excluded)
  }
  prepareDeliveries(){
    this.db.exec('BEGIN IMMEDIATE')
    try{
      let jobs
      while((jobs=this.db.prepare("SELECT id FROM jobs WHERE orthanc_id LIKE 'folder:%' AND state<>'DELIVERED' AND delivery_id IS NULL AND upload_id IS NULL ORDER BY rowid LIMIT 10000").all()).length){
        const id=randomUUID(),update=this.db.prepare('UPDATE jobs SET delivery_id=?,delivery_total=? WHERE id=?')
        for(const job of jobs)update.run(id,jobs.length,job.id)
      }
      this.db.exec('COMMIT')
    }catch(error){this.db.exec('ROLLBACK');throw error}
  }
  update(id,changes){
    const allowed=['state','path','sha256','size_bytes','upload_id','attempts','next_attempt_at','error_code','delivered_at']
    const keys=Object.keys(changes)
    if(!keys.length||keys.some(key=>!allowed.includes(key)))throw new Error('INVALID_QUEUE_UPDATE')
    this.db.prepare(`UPDATE jobs SET ${keys.map(key=>`${key}=?`).join(',')} WHERE id=?`).run(...keys.map(key=>changes[key]),id)
  }
  failed(job,maxAttempts,code){
    const attempts=job.attempts+1
    if(job.state==='FAILED' || job.state==='CLOUD_PROCESSING'){
      this.update(job.id,{attempts,next_attempt_at:Date.now()+retryDelay(attempts)})
      return
    }
    this.update(job.id,{attempts,state:attempts>=maxAttempts?'FAILED':job.upload_id?'VALIDATING':'PENDING',error_code:code,next_attempt_at:Date.now()+retryDelay(attempts)})
  }
  retryFailed(desktop=false){
    const keep=desktop?" AND (error_code IS NULL OR error_code NOT GLOB 'CLOUD_*')":""
    this.db.exec("UPDATE jobs SET state=CASE WHEN upload_id IS NULL THEN 'PENDING' ELSE 'VALIDATING' END,attempts=0,next_attempt_at=0,error_code=NULL WHERE state='FAILED'"+keep)
    if(desktop)this.db.exec("UPDATE jobs SET next_attempt_at=0 WHERE state='FAILED' AND (error_code='CLOUD_REVIEW_REQUIRED' OR error_code GLOB 'CLOUD_QUARANTINED*')")
  }
  desktopFailures(){
    const failureGroups=this.db.prepare("SELECT error_code AS code,COUNT(*) AS total FROM jobs WHERE state='FAILED' GROUP BY error_code ORDER BY total DESC,error_code").all()
    const reprocessIds=this.db.prepare(`SELECT upload_id FROM jobs WHERE state='FAILED' AND upload_id IS NOT NULL AND
      error_code IN ('CLOUD_QUARANTINED_VALIDATION','CLOUD_QUARANTINED_INTAKE') ORDER BY rowid LIMIT 50`).all().map(row=>row.upload_id)
    return {failureGroups,reprocessIds}
  }
  diagnostics(){return this.db.prepare("SELECT SUM(state NOT IN ('DELIVERED','FAILED')) AS pending,SUM(state='FAILED') AS failed FROM jobs").get()}
  deliveredCount(){return this.db.prepare("SELECT count(*) AS n FROM jobs WHERE state='DELIVERED'").get().n}
  deliveredCopies(){return this.db.prepare("SELECT id,path,sha256 FROM jobs WHERE state='DELIVERED' AND path IS NOT NULL LIMIT 500").all()}
  alreadyDelivered(sha256){return Boolean(this.db.prepare("SELECT 1 FROM jobs WHERE orthanc_id=? AND state='DELIVERED'").get('folder:'+sha256))}
  close(){this.db.close()}
}
