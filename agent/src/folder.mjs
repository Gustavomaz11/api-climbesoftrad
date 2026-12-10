import { createHash, randomUUID } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { lstat, open, readdir, rename, statfs, unlink } from 'node:fs/promises'
import { dirname, extname, join } from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'

import { fileFingerprint as fingerprint } from './folder-file-identity.mjs'
import { spoolZipDicoms } from './zip-dicom.mjs'

// Polling also discovers existing files and files copied while the service was offline.
const walk = async function* (directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue
    const path = join(directory, entry.name)
    if (entry.isDirectory()) yield* walk(path)
    else if (entry.isFile()) yield path
  }
}

const spoolFile = async (config, queue, path, initial, stamp) => {
  const file = await open(path, 'r')
  const temporary = join(config.dataDirectory, randomUUID() + '.partial')
  try {
    const header = Buffer.alloc(132)
    await file.read(header, 0, header.length, 0)
    if (header.toString('ascii', 128, 132) !== 'DICM') {
      queue.ignoreFile(path, stamp)
      return
    }
    const space = await statfs(config.dataDirectory)
    if (space.bavail * space.bsize - initial.size < config.minFreeBytes) throw new Error('DISK_SPACE_LOW')
    const hash = createHash('sha256')
    let size = 0
    const checksum = new Transform({ transform(chunk, encoding, callback) {
      size += chunk.length
      if (size > initial.size || size > 1024 ** 3) return callback(new Error('FILE_CHANGED_DURING_COPY'))
      hash.update(chunk)
      callback(null, chunk)
    } })
    await pipeline(file.createReadStream({ start: 0, autoClose: false }), checksum, createWriteStream(temporary, { flags: 'wx', mode: 0o600 }))
    if (size !== initial.size || fingerprint(await file.stat()) !== stamp || fingerprint(await lstat(path)) !== stamp) throw new Error('FILE_CHANGED_DURING_COPY')
    const sha256 = hash.digest('hex'), spool = join(config.dataDirectory, sha256 + '.dcm')
    if (config.desktop && queue.alreadyDelivered(sha256)) {
      queue.ignoreFile(path, stamp)
      return
    }
    await rename(temporary, spool)
    queue.enqueueFile(path, stamp, { id: randomUUID(), path: spool, sha256, size_bytes: size })
  } finally {
    await file.close()
    await unlink(temporary).catch(() => {})
  }
}

export const pollFolder = async (config, queue, now = Date.now()) => {
  let failures = 0, unsettled = 0
  if (config.desktop) {
    // Recheck the selected path in case a parent was replaced with a junction while the app was closed.
    for (let dir = config.watchDirectory; ; dir = dirname(dir)) {
      if ((await lstat(dir)).isSymbolicLink()) throw new Error('WATCH_DIRECTORY_CHANGED')
      if (dir === dirname(dir)) break
    }
  }
  for await (const path of walk(config.watchDirectory)) {
    try {
      const stat = await lstat(path)
      if (!stat.isFile() || !stat.size) continue
      const stamp = fingerprint(stat), archive = extname(path).toLowerCase() === '.zip'
      const processingStamp = archive ? stamp + ':zip-v1' : stamp
      const observed = queue.observeFile(path, processingStamp, now)
      if (observed.processed) continue
      if (now - observed.observed_at < config.stableSeconds * 1000) { unsettled++; continue }
      if (stat.size > 1024 ** 3) throw new Error('DICOM_TOO_LARGE')
      if (archive) await spoolZipDicoms(config, queue, path, stamp, processingStamp)
      else await spoolFile(config, queue, path, stat, stamp)
    } catch (error) {
      if (error.code !== 'ENOENT') failures++
    }
  }
  if (failures) throw new Error('FOLDER_FILES_UNAVAILABLE')
  return { unsettled }
}

export const releaseDeliveredCopies = async (dataDirectory, queue) => {
  for (const job of queue.deliveredCopies()) {
    if (!/^[a-f0-9]{64}$/.test(job.sha256)) continue
    const spool = join(dataDirectory, job.sha256 + '.dcm')
    if (job.path !== spool) continue
    try {
      await unlink(spool)
    } catch (error) {
      if (error.code !== 'ENOENT') continue
    }
    // Keep the delivery receipt and hash for deduplication after removing the private copy.
    queue.update(job.id, { path: null })
  }
}
