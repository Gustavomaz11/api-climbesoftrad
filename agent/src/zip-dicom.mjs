import { createHash, randomUUID } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { lstat, mkdtemp, rename, rm, statfs, unlink } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { crc32 } from 'node:zlib'
import yauzl from 'yauzl'
import { fileFingerprint } from './folder-file-identity.mjs'

const spoolEntry = async (zip, entry, directory) => {
  const path = join(directory, randomUUID() + '.partial'), header = Buffer.alloc(132)
  const hash = createHash('sha256')
  let size = 0, crc = 0
  const checksum = new Transform({ transform(chunk, encoding, callback) {
    if (size < header.length) chunk.copy(header, size, 0, header.length - size)
    size += chunk.length
    if (size > entry.uncompressedSize || size > 1024 ** 3) return callback(new Error('ZIP_ENTRY_TOO_LARGE'))
    hash.update(chunk)
    crc = crc32(chunk, crc)
    callback(null, chunk)
  } })
  await pipeline(await zip.openReadStreamPromise(entry), checksum, createWriteStream(path, { flags: 'wx', mode: 0o600 }))
  if (size !== entry.uncompressedSize || crc !== entry.crc32) throw new Error('ZIP_ENTRY_INTEGRITY_FAILED')
  if (header.toString('ascii', 128, 132) !== 'DICM') {
    await unlink(path)
    return null
  }
  return { id: randomUUID(), path, sha256: hash.digest('hex'), size_bytes: size }
}

export const spoolZipDicoms = async (config, queue, path, fingerprint, processingFingerprint) => {
  const zip = await yauzl.openPromise(path, { autoClose: false, validateEntrySizes: true })
  const directory = await mkdtemp(join(config.dataDirectory, 'zip-'))
  const jobs = []
  let total = 0
  try {
    if (zip.entryCount > (config.zipMaxEntries ?? 10000)) throw new Error('ZIP_TOO_MANY_ENTRIES')
    for await (const entry of zip.eachEntry()) {
      if (entry.fileName.endsWith('/')) continue
      if (entry.isEncrypted()) throw new Error('ZIP_ENCRYPTED_UNSUPPORTED')
      if (((entry.externalFileAttributes >>> 16) & 0xf000) === 0xa000) throw new Error('ZIP_SYMLINK_UNSUPPORTED')
      total += entry.uncompressedSize
      if (entry.uncompressedSize > 1024 ** 3 || total > (config.zipMaxBytes ?? 4 * 1024 ** 3)) throw new Error('ZIP_TOO_LARGE')
      const space = await statfs(config.dataDirectory)
      if (space.bavail * space.bsize - entry.uncompressedSize < config.minFreeBytes) throw new Error('DISK_SPACE_LOW')
      const job = await spoolEntry(zip, entry, directory)
      if (job) jobs.push(job)
    }
    if (fileFingerprint(await lstat(path)) !== fingerprint) throw new Error('FILE_CHANGED_DURING_COPY')
    // No member enters the delivery queue until the entire archive has passed validation.
    for (const job of jobs) {
      if (config.desktop && queue.alreadyDelivered(job.sha256)) continue
      const destination = join(config.dataDirectory, job.sha256 + '.dcm')
      await rename(job.path, destination)
      job.path = destination
    }
    queue.enqueueFiles(path, processingFingerprint, jobs)
  } finally {
    zip.close()
    const within = relative(resolve(config.dataDirectory), resolve(directory))
    if (!within || within.startsWith('..') || isAbsolute(within)) throw new Error('INVALID_ZIP_TEMP_DIRECTORY')
    await rm(directory, { recursive: true, force: true })
  }
}
