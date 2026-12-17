import archiver from 'archiver'
import { once } from 'node:events'
import type { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { Response } from 'express'
import { NotFoundException, ServiceUnavailableException } from '@nestjs/common'
import { dicomDisposition } from './dicom-download-name'

export interface DicomZipFile {
  studyUid: string; seriesUid: string; instanceUid: string
  sha256: string; sizeBytes: number; storageKey: string
}

export async function streamDicomZip(files: DicomZipFile[], response: Response, patientName: string | undefined,
  open: (key: string) => Promise<Readable>) {
  const first = files[0]
  if (!first) throw new NotFoundException('Sem imagens para baixar.')
  let input = await open(first.storageKey).catch(() => { throw new ServiceUnavailableException('Arquivo DICOM indisponível no armazenamento.') })
  if (response.destroyed) { input.destroy(); return false }
  response.setHeader('Content-Type', 'application/zip')
  response.setHeader('Content-Disposition', dicomDisposition(patientName, 'zip'))
  response.setHeader('Cache-Control', 'private, no-store')
  response.setHeader('Referrer-Policy', 'no-referrer')
  const archive = archiver('zip', { store: true })
  const stopped = new AbortController()
  const stop = () => { stopped.abort(); input.destroy(); archive.abort() }
  response.once('close', stop)
  const delivered = pipeline(archive, response).then(() => true, () => { stop(); return false })
  const manifest = []
  try {
    for (const [index, { storageKey, ...instance }] of files.entries()) {
      if (stopped.signal.aborted) break
      const path = `${instance.studyUid}/${instance.seriesUid}/${instance.instanceUid}.dcm`
      if (index > 0) input = await open(storageKey)
      if (stopped.signal.aborted) { input.destroy(); break }
      input.once('error', error => archive.destroy(error))
      const written = once(archive, 'entry', { signal: stopped.signal })
      archive.append(input, { name: path })
      await written
      manifest.push({ ...instance, path })
    }
    if (!stopped.signal.aborted) {
      archive.append(JSON.stringify({ version: 1, instances: manifest }, null, 2), { name: 'manifest.json' })
      void archive.finalize().catch(() => response.destroy())
    }
    return await delivered
  } catch {
    response.destroy()
    return false
  } finally {
    response.off('close', stop)
    stop()
  }
}
