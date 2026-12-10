import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { readConfig } from './config.mjs'
import { cloudFailureCode } from './cloud-outcome.mjs'
import { agentRequest } from './upload-client.mjs'

// One-shot support command, independent of the running sender. Only aggregate codes leave stdout.
try {
  const config = await readConfig()
  const db = new DatabaseSync(join(config.dataDirectory, 'queue.sqlite'), { readOnly: true })
  let jobs
  try {
    jobs = db.prepare("SELECT DISTINCT upload_id FROM jobs WHERE state='FAILED' AND upload_id IS NOT NULL ORDER BY upload_id LIMIT 50").all()
  } finally { db.close() }
  const counts = Object.create(null)
  for (const { upload_id: id } of jobs) {
    if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) throw new Error('INVALID_SESSION_ID')
    const session = await agentRequest(config, '/uploads/' + id)
    const code = cloudFailureCode(session) ?? (['AWAITING_REVIEW','FORWARDED','PUBLISHED'].includes(session.status) ? 'DELIVERED' : 'OTHER_STATUS')
    counts[code] = (counts[code] ?? 0) + 1
  }
  console.log(JSON.stringify({ checked: jobs.length, counts }))
} catch (error) {
  console.error(/^API_HTTP_\d{3}$|^AGENT_CREDENTIAL_REVOKED$/.test(error.message) ? error.message : 'DIAGNOSTIC_UNAVAILABLE')
  process.exitCode = 1
}
