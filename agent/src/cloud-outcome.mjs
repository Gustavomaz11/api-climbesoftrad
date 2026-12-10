// Store only known categories in the local queue. Free-form reasons can contain clinical data.
const rejections = new Map([
  ['Conteúdo inválido, formato incompatível ou cabeçalho DICOM não suportado.', 'CLOUD_REJECTED_FORMAT'],
  ['Integridade ou tamanho divergente.', 'CLOUD_REJECTED_INTEGRITY'],
  ['Tamanho total divergente.', 'CLOUD_REJECTED_INTEGRITY'],
])

const holds = new Map([
  ['Validação ou publicação indisponível. Reprocessamento necessário.', 'CLOUD_QUARANTINED_VALIDATION'],
  ['Ingestão indisponível ou origem sem autorização. Reprocessamento necessário.', 'CLOUD_QUARANTINED_INTAKE'],
])

export function cloudFailureCode(session) {
  if (session.status === 'REJECTED') return rejections.get(session.validationReason) ?? 'CLOUD_REJECTED'
  if (session.status === 'QUARANTINED') return holds.get(session.validationReason) ?? 'CLOUD_QUARANTINED'
  return null
}

export function recordCloudOutcome(session, jobId, queue) {
  if (['PUBLISHED', 'AWAITING_REVIEW', 'FORWARDED'].includes(session.status)) {
    queue.update(jobId, { state: 'DELIVERED', delivered_at: Date.now(), error_code: null })
    return true
  }
  const code = cloudFailureCode(session)
  if (!code) return false
  queue.update(jobId, { state: 'FAILED', error_code: code, next_attempt_at: Date.now() + 10 * 60 * 1000 })
  return true
}
