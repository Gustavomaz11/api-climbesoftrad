import { Readable } from 'node:stream'
import { createHash } from 'node:crypto'
import { FileValidationService } from './file-validation.service'
import type { R2MultipartStorage } from './r2-multipart-storage.service'
import { syntheticDicom, syntheticPdf } from '../../../test/synthetic-documents'
describe('Structural file validation', () => {
  const storage = { stream: jest.fn(() => Promise.resolve(Readable.from('invalid'))) }
  const service = new FileValidationService(storage as unknown as R2MultipartStorage)
  it('requires real PDF structure and rejects disguised content', async () => {
    await expect(
      service.buffered(Buffer.from('%PDF-1.7\nnot a document'), 'application/pdf'),
    ).rejects.toThrow('Conteúdo inválido')
    await expect(service.buffered(await syntheticPdf(), 'application/pdf')).resolves.toBeNull()
  })
  it('returns the study metadata after verifying the complete DICOM', async () => {
    const study = '1.2.826.0.1.3680043.10.800.7'
    const bytes = syntheticDicom({ study })
    storage.stream.mockResolvedValueOnce(Readable.from(bytes))
    await expect(service.stored({
      storageKey: 'test', kind: 'DICOM', contentType: 'application/dicom',
      sizeBytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'),
    })).resolves.toMatchObject({ tags: { studyUid: study } })
  })
  it('rejects truncated DICOM pixel data without buffering an entire study', async () => {
    const bytes = syntheticDicom().subarray(0, -1)
    storage.stream.mockResolvedValueOnce(Readable.from(bytes))
    await expect(
      service.stored({
        storageKey: 'test',
        kind: 'DICOM',
        sizeBytes: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        contentType: 'application/dicom',
      }),
    ).rejects.toThrow('Conteúdo inválido')
  })
})
