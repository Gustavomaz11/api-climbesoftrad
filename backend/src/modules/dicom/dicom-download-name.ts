type DicomExtension = 'zip' | 'dcm' | 'dicom'

export function dicomAttachmentExtension(originalName: string) {
  return /\.dicom$/i.test(originalName) ? 'dicom' : 'dcm'
}

export function dicomDownloadName(patientName: string | null | undefined, extension: DicomExtension) {
  const normalized = (patientName ?? '').normalize('NFC').toUpperCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, '_')
    .replace(/^_|_$/g, '')

  // Leave room for the extension on filesystems with a 255-byte filename limit.
  let name = ''
  let bytes = 0
  for (const character of normalized) {
    bytes += Buffer.byteLength(character)
    if (bytes > 240) break
    name += character
  }
  name = name.replace(/_$/, '')
  if (!/[\p{L}\p{N}]/u.test(name)) name = 'ESTUDO_DICOM'
  if (/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/.test(name)) name = '_' + name
  return `${name}.${extension}`
}

export function dicomDisposition(patientName: string | undefined, extension: DicomExtension) {
  const filename = dicomDownloadName(patientName, extension)
  if (/^[A-Z0-9_]+\.[a-z]+$/.test(filename)) return `attachment; filename="${filename}"`
  const ascii = patientName?.normalize('NFD').replace(/\p{M}/gu, '').replace(/[^A-Za-z0-9]/g, ' ')
  return `attachment; filename="${dicomDownloadName(ascii, extension)}"; filename*=UTF-8''${encodeURIComponent(filename)}`
}
