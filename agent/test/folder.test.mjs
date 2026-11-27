import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, appendFile, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PersistentQueue } from '../src/queue.mjs'
import { pollFolder } from '../src/folder.mjs'
import { validateConfig } from '../src/config.mjs'

test('folder waits for stable files, groups retransmissions by hash and survives restart', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sourad-folder-'))
  const watchDirectory = join(root, 'inbox'), dataDirectory = join(root, 'spool')
  await mkdir(join(watchDirectory, 'patient'), { recursive: true })
  await mkdir(dataDirectory)
  const config = { watchDirectory, dataDirectory, stableSeconds: 1, minFreeBytes: 0 }
  const path = join(watchDirectory, 'patient', 'image')
  const bytes = Buffer.concat([Buffer.alloc(128), Buffer.from('DICM'), Buffer.from('synthetic')])
  await writeFile(path, bytes)
  await writeFile(join(watchDirectory, 'ignore.txt'), 'not a DICOM')
  let queue = new PersistentQueue(join(dataDirectory, 'queue.sqlite'))
  try {
    assert.equal((await pollFolder(config, queue, 1000)).unsettled,2)
    assert.equal(queue.next(), undefined)
    await appendFile(path, 'more')
    assert.equal((await pollFolder(config, queue, 2000)).unsettled,1)
    assert.equal(queue.next(), undefined)
    assert.equal((await pollFolder(config, queue, 3100)).unsettled,0)
    const job = queue.next()
    assert.ok(job)
    assert.deepEqual(await readFile(job.path), Buffer.concat([bytes, Buffer.from('more')]))
    queue.update(job.id, { state: 'DELIVERED', delivered_at: 3100 })
    queue.close()
    queue = new PersistentQueue(join(dataDirectory, 'queue.sqlite'))
    await writeFile(join(watchDirectory, 'copy.dcm'), await readFile(path))
    await pollFolder(config, queue, 4000)
    await pollFolder(config, queue, 5100)
    assert.equal(queue.next(), undefined)
    assert.equal(queue.db.prepare('SELECT COUNT(*) AS count FROM jobs').get().count, 1)
    assert.deepEqual(await readFile(path), Buffer.concat([bytes, Buffer.from('more')]))
  } finally {
    queue.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('folder configuration does not need Orthanc and keeps the spool outside the inbox', () => {
  const input = { unitId: '00000000-0000-4000-8000-000000000001', token: 'a'.repeat(43), apiUrl: 'https://example.test/api/v1', source: 'FOLDER', watchDirectory: 'inbox', dataDirectory: 'spool' }
  assert.equal(validateConfig(input).source, 'FOLDER')
  assert.throws(() => validateConfig({ ...input, dataDirectory: join('inbox', 'spool') }), /SPOOL_INSIDE/)
  assert.throws(() => validateConfig({ ...input, pollSeconds: 0 }), /POLL/)
})
