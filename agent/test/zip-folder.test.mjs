import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import yazl from 'yazl'
import { PersistentQueue } from '../src/queue.mjs'
import { pollFolder } from '../src/folder.mjs'

const dicom = (value) => Buffer.concat([Buffer.alloc(128), Buffer.from('DICM'), Buffer.from(value)])
const archive = (entries, options = {}) => new Promise((resolve, reject) => {
  const zip = new yazl.ZipFile(), chunks = []
  zip.outputStream.on('data', chunk => chunks.push(chunk))
  zip.outputStream.on('end', () => resolve(Buffer.concat(chunks)))
  zip.outputStream.on('error', reject)
  for (const [name, bytes] of entries) zip.addBuffer(bytes, name, options)
  zip.end()
})
const fixture = async (run) => {
  const root = await mkdtemp(join(tmpdir(), 'sourad-zip-'))
  const watchDirectory = join(root, 'inbox'), dataDirectory = join(root, 'spool')
  await mkdir(watchDirectory)
  await mkdir(dataDirectory)
  const queue = new PersistentQueue(join(dataDirectory, 'queue.sqlite'))
  try { await run({ watchDirectory, dataDirectory, stableSeconds: 1, minFreeBytes: 0 }, queue) }
  finally { queue.close(); await rm(root, { recursive: true, force: true }) }
}

test('stable ZIP imports nested DICOMs without extracting into the watched folder, preserves the archive and deduplicates', async () => fixture(async (config, queue) => {
  const first = dicom('one'), second = dicom('two')
  const bytes = await archive([['patient/one.dcm', first], ['patient/two', second], ['readme.txt', Buffer.from('not DICOM')]])
  const path = join(config.watchDirectory, 'study.zip')
  await writeFile(path, bytes)
  await pollFolder(config, queue, 1000)
  assert.equal(queue.next(), undefined)
  await pollFolder(config, queue, 2100)
  const jobs = queue.db.prepare('SELECT * FROM jobs').all()
  assert.equal(jobs.length, 2)
  assert.deepEqual(await readFile(jobs[0].path), first)
  assert.deepEqual(await readFile(jobs[1].path), second)
  assert.deepEqual(await readFile(path), bytes)
  for (const job of jobs) queue.update(job.id, { state: 'DELIVERED', delivered_at: 2100 })
  await writeFile(join(config.watchDirectory, 'copy.ZIP'), bytes)
  await writeFile(join(config.watchDirectory, 'one.dcm'), first)
  await pollFolder(config, queue, 3000)
  await pollFolder(config, queue, 4100)
  assert.equal(queue.db.prepare('SELECT COUNT(*) AS count FROM jobs').get().count, 2)
  assert.equal(queue.next(), undefined)
}))

test('previously ignored ZIP is reconsidered after upgrading the folder reader', async () => fixture(async (config, queue) => {
  const bytes = await archive([['image.dcm', dicom('upgrade')]])
  const path = join(config.watchDirectory, 'existing.zip')
  await writeFile(path, bytes)
  queue.observeFile(path, 'legacy-reader', 0)
  queue.ignoreFile(path, 'legacy-reader')
  await pollFolder(config, queue, 1000)
  await pollFolder(config, queue, 2100)
  assert.ok(queue.next())
}))

test('archive expansion limits and damaged ZIPs never publish a partial batch', async () => fixture(async (config, queue) => {
  await writeFile(join(config.watchDirectory, 'too-many.zip'), await archive([['one.dcm', dicom('one')], ['two.dcm', dicom('two')]]))
  await pollFolder({ ...config, zipMaxEntries: 1 }, queue, 1000)
  await assert.rejects(pollFolder({ ...config, zipMaxEntries: 1 }, queue, 2100), /FOLDER_FILES_UNAVAILABLE/)
  assert.equal(queue.next(), undefined)
  await writeFile(join(config.watchDirectory, 'broken.zip'), Buffer.from('PK\x03\x04incomplete'))
  await pollFolder({ ...config, zipMaxEntries: 1 }, queue, 3000).catch(() => {})
  await assert.rejects(pollFolder({ ...config, zipMaxEntries: 1 }, queue, 4100), /FOLDER_FILES_UNAVAILABLE/)
  assert.equal(queue.next(), undefined)
}))

test('a CRC failure in a later member rolls back the whole ZIP batch', async () => fixture(async (config, queue) => {
  const bytes = await archive([['one.dcm', dicom('crc-one')], ['two.dcm', dicom('crc-two')]], { compress: false })
  bytes[bytes.indexOf(Buffer.from('crc-two'))] ^= 1
  await writeFile(join(config.watchDirectory, 'corrupt.zip'), bytes)
  await pollFolder(config, queue, 1000)
  await assert.rejects(pollFolder(config, queue, 2100), /FOLDER_FILES_UNAVAILABLE/)
  assert.equal(queue.next(), undefined)
}))

test('ZIP path traversal is rejected before any member is queued', async () => fixture(async (config, queue) => {
  const bytes = await archive([['aa/image.dcm', dicom('path-test')]])
  const name = Buffer.from('aa/image.dcm'), replacement = Buffer.from('../image.dcm')
  for (let position = bytes.indexOf(name); position !== -1; position = bytes.indexOf(name, position + name.length)) replacement.copy(bytes, position)
  await writeFile(join(config.watchDirectory, 'unsafe.zip'), bytes)
  await pollFolder(config, queue, 1000)
  await assert.rejects(pollFolder(config, queue, 2100), /FOLDER_FILES_UNAVAILABLE/)
  assert.equal(queue.next(), undefined)
}))
