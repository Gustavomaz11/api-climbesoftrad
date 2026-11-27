import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp,unlink,rmdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PersistentQueue,retryDelay } from '../src/queue.mjs'
import { validateConfig } from '../src/config.mjs'
test('queue survives restart, deduplicates changes and retains delivery evidence',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'sourad-agent-test-')),path=join(dir,'queue.sqlite')
  let queue=new PersistentQueue(path)
  try{
    queue.checkpoint(10,[{id:'one',orthancId:'instance'}]);queue.checkpoint(11,[{id:'two',orthancId:'instance'}])
    assert.equal(queue.sequence,11);assert.equal(queue.next().id,'one')
    queue.update('one',{path:'retained.dcm',sha256:'a'.repeat(64),size_bytes:10,upload_id:'cloud',state:'VALIDATING'})
    queue.close();queue=new PersistentQueue(path)
    assert.equal(queue.next().upload_id,'cloud')
    queue.failed(queue.next(),1,'NETWORK_UNAVAILABLE');assert.equal(queue.next(),undefined)
    queue.retryFailed();assert.equal(queue.next().path,'retained.dcm')
    queue.update('one',{state:'DELIVERED',delivered_at:Date.now()});assert.equal(queue.next(),undefined)
    assert.equal(queue.db.prepare('SELECT path FROM jobs').get().path,'retained.dcm')
  }finally{queue.close();for(const suffix of ['','-wal','-shm'])await unlink(path+suffix).catch(()=>{});await rmdir(dir)}
})
test('retry delays are bounded and credentials restrict configuration',()=>{
  assert.equal(retryDelay(1),5000);assert.equal(retryDelay(20),1800000)
  assert.throws(()=>validateConfig({}),/UNIT_CONFIG/)
  assert.throws(()=>validateConfig({unitId:'0'.repeat(36),dataDirectory:'data',token:'a'.repeat(43),apiUrl:'http://public.example/api',orthancUrl:'http://localhost:8042',orthancUsername:'agent',orthancPassword:'secret'}),/HTTPS/)
})

test('folder delivery manifest survives restart and excludes already registered legacy uploads',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'sourad-manifest-')),path=join(dir,'queue.sqlite')
  let queue=new PersistentQueue(path)
  try{
    queue.enqueueFiles('archive','stamp',[{id:'legacy',path:'a.dcm',sha256:'a'.repeat(64),size_bytes:1},{id:'first',path:'b.dcm',sha256:'b'.repeat(64),size_bytes:1},{id:'second',path:'c.dcm',sha256:'c'.repeat(64),size_bytes:1}])
    queue.update('legacy',{upload_id:'existing-cloud-upload'})
    queue.prepareDeliveries()
    const rows=queue.db.prepare('SELECT id,delivery_id,delivery_total FROM jobs ORDER BY rowid').all()
    assert.equal(rows[0].delivery_id,null)
    assert.equal(rows[1].delivery_total,2)
    assert.equal(rows[1].delivery_id,rows[2].delivery_id)
    queue.close();queue=new PersistentQueue(path);queue.prepareDeliveries()
    assert.equal(queue.db.prepare('SELECT delivery_id FROM jobs WHERE id=?').get('first').delivery_id,rows[1].delivery_id)
    queue.enqueueFile('new','new-stamp',{id:'third',path:'d.dcm',sha256:'d'.repeat(64),size_bytes:1});queue.prepareDeliveries()
    const third=queue.db.prepare('SELECT delivery_id,delivery_total FROM jobs WHERE id=?').get('third')
    assert.notEqual(third.delivery_id,rows[1].delivery_id);assert.equal(third.delivery_total,1)
  }finally{queue.close();for(const suffix of ['','-wal','-shm'])await unlink(path+suffix).catch(()=>{});await rmdir(dir)}
})
