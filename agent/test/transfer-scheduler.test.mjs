import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { PersistentQueue } from '../src/queue.mjs'
import { TransferScheduler } from '../src/transfer-scheduler.mjs'
import { validateConfig } from '../src/config.mjs'

test('a slow file does not block other slots and failures retain the correct job after spooling', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sourad-scheduler-'))
  const queue = new PersistentQueue(join(root, 'queue.sqlite'))
  let release, scheduler
  const blocked = new Promise(resolve => { release = resolve })
  const delivered = [], errors = []
  try {
    queue.checkpoint(1, Array.from({ length: 7 }, (_, index) => ({ id: String(index), orthancId: String(index) })))
    scheduler = new TransferScheduler({ uploadConcurrency: 2, maxAttempts: 1 }, queue, {
      spool: async (_config, job, pending) => {
        if (job.id === '0') await blocked
        pending.update(job.id, { path: `${job.id}.dcm`, upload_id: `upload-${job.id}` })
      },
      deliver: async (_config, job, pending) => {
        assert.equal(job.path, `${job.id}.dcm`)
        if (job.id === '3') throw new Error('PART_UPLOAD_FAILED')
        delivered.push(job.id)
        pending.update(job.id, { state: 'DELIVERED' })
      },
      onError: code => errors.push(code),
    })
    const deadline = Date.now() + 2000
    do { scheduler.startReady(); await scheduler.wait(10) } while (delivered.length < 5 && Date.now() < deadline)
    assert.equal(delivered.length, 5, 'The second slot must keep draining while the first file is blocked')
    assert.equal(queue.get('0').state, 'PENDING')
    assert.equal(queue.get('3').state, 'FAILED')
    assert.equal(queue.get('3').upload_id, 'upload-3')
    assert.deepEqual(errors, ['PART_UPLOAD_FAILED'])
    release()
    await scheduler.settle()
    assert.equal(delivered.length, 6)
    assert.equal(new Set(delivered).size, 6)
    assert.equal(queue.diagnostics().pending, 0)
    assert.equal(queue.diagnostics().failed, 1)
  } finally {
    release()
    await scheduler?.settle()
    queue.close()
    assert.ok(resolve(root).startsWith(resolve(tmpdir()) + sep))
    await rm(root, { recursive: true, force: true })
  }
})

test('transfer concurrency defaults to four and rejects unsafe or malformed limits', () => {
  const input = { source: 'FOLDER', apiUrl: 'http://localhost:3000/api/v1', unitId: '00000000-0000-4000-8000-000000000001', token: 'a'.repeat(43), watchDirectory: 'inbox', dataDirectory: 'spool' }
  assert.equal(validateConfig(input).uploadConcurrency, 4)
  for (const uploadConcurrency of [0, 9, 1.5, '4']) assert.throws(() => validateConfig({ ...input, uploadConcurrency }), /INVALID_UPLOAD_CONCURRENCY/)
  assert.equal(validateConfig({ ...input, uploadConcurrency: 1 }).uploadConcurrency, 1)
})
