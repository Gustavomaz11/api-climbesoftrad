import type { StoredObjectEntity } from '../../database/entities/stored-object.entity'
import type { R2ObjectStorage } from '../exams/r2-object-storage.service'
import { dicomAttachmentExtension, dicomDownloadName } from '../dicom/dicom-download-name'
import { hospitalFileType } from '../exams/uploaded-file-security'

export const hospitalPreviewTypes = new Set(['application/pdf', 'image/png', 'image/jpeg', 'image/gif', 'image/webp'])

export async function hospitalFileAccess(storage: R2ObjectStorage, object: StoredObjectEntity, expiresIn: number, patientName: string | undefined) {
  let contentType = object.contentType
  // Older uploads were all saved as binary. A filename alone must never authorize inline rendering.
  if (contentType === 'application/octet-stream' && object.sizeBytes && /\.(pdf|png|jpe?g|gif|webp|dcm|dicom)$/i.test(object.originalName)) {
    contentType = hospitalFileType(await storage.readHeader(object.storageKey, 132))
  }
  const url = hospitalPreviewTypes.has(contentType)
    ? await storage.signedGetUrl(object.storageKey, expiresIn, contentType)
    : await storage.signedGetUrl(object.storageKey, expiresIn)
  if (contentType === 'application/dicom') {
    const extension = dicomAttachmentExtension(object.originalName)
    return { url, contentType, downloadName: dicomDownloadName(patientName, extension) }
  }
  return { url, contentType }
}
