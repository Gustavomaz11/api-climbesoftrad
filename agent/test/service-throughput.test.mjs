import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { PersistentQueue } from '../src/queue.mjs'

test('service drains a study concurrently without sleeping between images or releasing incomplete reception', { timeout: 15000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'sourad-throughput-'))
  const watchDirectory = join(root, 'inbox'), dataDirectory = join(root, 'spool')
  await mkdir(watchDirectory)
  await mkdir(dataDirectory)
  const queue = new PersistentQueue(join(dataDirectory, 'queue.sqlite'))
  const count = 20, sessions = new Map(), heartbeats = [], manifests = []
  let active = 0, maxActive = 0, child, stderr = ''
  const server = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const url = request.url
    const send = (value) => { response.setHeader('Content-Type', 'application/json'); response.end(JSON.stringify(value)) }
    if (url === '/api/v1/dicom-agent/heartbeat') {
      heartbeats.push(JSON.parse(Buffer.concat(chunks)))
      return send({ ok: true })
    }
    if (url === '/api/v1/dicom-agent/uploads') {
      manifests.push(JSON.parse(Buffer.concat(chunks)))
      maxActive = Math.max(maxActive, ++active)
      await delay(40)
      active--
      const id = String(sessions.size + 1)
      sessions.set(id, false)
      return send({ id, status: 'UPLOADING', partSize: 1024, parts: [] })
    }
    if (url.includes('/parts/')) return send({ url: `http://127.0.0.1:${server.address().port}/part` })
    if (url === '/part') return send({ ok: true })
    const id = url.split('/')[5]
    if (url.endsWith('/complete')) { sessions.set(id, true); return send({ status: 'RECEIVED' }) }
    return send({ id, status: sessions.get(id) ? 'AWAITING_REVIEW' : 'UPLOADING', parts: [] })
  })
  try {
    const jobs = []
    for (let index = 0; index < count; index++) {
      const path = join(dataDirectory, `${index}.dcm`)
      await writeFile(path, Buffer.alloc(132, index))
      jobs.push({ id: `synthetic-${index}`, path, sha256: index.toString(16).padStart(64, '0'), size_bytes: 132 })
    }
    queue.enqueueFiles('synthetic-study', 'stable', jobs)
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const configPath = join(root, 'config.json')
    await writeFile(configPath, JSON.stringify({ source: 'FOLDER', apiUrl: `http://127.0.0.1:${server.address().port}/api/v1`, unitId: '00000000-0000-4000-8000-000000000001', token: 'a'.repeat(43), watchDirectory, dataDirectory, pollSeconds: 1, stableSeconds: 1, minFreeBytes: 0 }))
    const started = performance.now()
    child = spawn(process.execPath, [fileURLToPath(new URL('../src/service.mjs', import.meta.url))], { env: { ...process.env, SOURAD_AGENT_CONFIG: configPath }, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true })
    child.stderr.on('data', chunk => { stderr += chunk.toString() })
    while (sessions.size < count && performance.now() - started < 2500 && child.exitCode === null) await delay(20)
    assert.equal(sessions.size, count, `Upload scheduler left ${count - sessions.size} files waiting: ${stderr}`)
    const uploadedMs = Math.round(performance.now() - started)
    assert.ok(maxActive > 1 && maxActive <= 4, `Expected bounded concurrency, observed ${maxActive}`)
    assert.equal(heartbeats[0].pending, count)
    assert.equal(new Set(manifests.map(item => item.deliveryId)).size, 1)
    assert.ok(manifests.every(item => item.deliveryTotal === count))
    while (queue.diagnostics().pending && performance.now() - started < 6000) await delay(20)
    assert.equal(queue.diagnostics().pending, 0, 'Validation acknowledgments must progress independently of folder scans')
    assert.equal(queue.db.prepare("SELECT count(*) AS count FROM jobs WHERE state='DELIVERED'").get().count, count)
    t.diagnostic(JSON.stringify({ files: count, uploadedMs, acknowledgedMs: Math.round(performance.now() - started), maximumConcurrentUploads: maxActive, transport: 'local synthetic API' }))
  } finally {
    if (child && child.exitCode === null) { const ended = once(child, 'exit'); child.kill(); await ended }
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
    queue.close()
    assert.ok(resolve(root).startsWith(resolve(tmpdir()) + sep))
    await rm(root, { recursive: true, force: true })
  }
})
