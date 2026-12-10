import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { buffer } from 'node:stream/consumers'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

test('desktop resumes an offline folder, delivers to the selected hospital and releases only the spool copy', { timeout: 30000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'climbe-desktop-'))
  const watchDirectory = join(root, 'entrada'), dataDirectory = join(root, 'fila')
  const image = Buffer.concat([Buffer.alloc(128), Buffer.from('DICM desktop fixture')])
  const digest = createHash('sha256').update(image).digest('hex')
  const unitId = randomUUID(), token = 's'.repeat(43), session = randomUUID()
  const manifests = [], parts = new Map(), requests = []
  let online = false, complete = false, worker
  const server = createServer(async (req, res) => {
    const body = await buffer(req)
    requests.push({ url: req.url, auth: req.headers.authorization })
    const reply = value => res.end(JSON.stringify(value))
    if (!online) { res.writeHead(503).end(); return }
    if (req.url.endsWith('/heartbeat')) return reply({ status: 'OK' })
    if (req.url.endsWith('/uploads')) {
      manifests.push(JSON.parse(body))
      return reply({ id: session, status: 'UPLOADING', partSize: 100, parts: [] })
    }
    if (req.url.includes('/parts/')) return reply({ url: base + '/storage/' + req.url.split('/').pop() })
    if (req.url.startsWith('/storage/')) { parts.set(Number(req.url.split('/').pop()), body); return reply({}) }
    if (req.url.endsWith('/complete')) { complete = true; return reply({ status: 'RECEIVED' }) }
    return reply({ id: session, status: complete ? 'AWAITING_REVIEW' : 'UPLOADING', parts: [], partSize: 100 })
  })
  let base
  const start = () => {
    worker = spawn(process.execPath, [fileURLToPath(new URL('../src/service.mjs', import.meta.url))],
      { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true, env: { ...process.env, SOURAD_AGENT_CONFIG_STDIN: '1' } })
    worker.stdin.end(JSON.stringify({ source: 'FOLDER', desktop: true, apiUrl: base + '/api/v1', unitId, token,
      watchDirectory, dataDirectory, pollSeconds: 1, stableSeconds: 1, minFreeBytes: 0 }))
  }
  const stop = async () => {
    if (!worker || worker.exitCode !== null || worker.signalCode) return
    const done = once(worker, 'close')
    worker.kill()
    await done
  }
  const until = async condition => {
    const limit = Date.now() + 12000
    while (Date.now() < limit && worker.exitCode === null) {
      if (await condition()) return
      await delay(100)
    }
    assert.fail('Estado do agente: ' + JSON.stringify(await status()) + ', arquivos da fila: ' + (await readdir(dataDirectory)).join(', '))
  }
  const status = async () => JSON.parse(await readFile(join(dataDirectory, 'status.json'), 'utf8').catch(() => '{}'))
  try {
    await mkdir(join(watchDirectory, 'serie'), { recursive: true })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    base = 'http://127.0.0.1:' + server.address().port
    start()
    await until(async () => (await status()).online === false)
    const original = join(watchDirectory, 'serie', 'sem-extensao')
    await writeFile(original, image)
    await writeFile(join(watchDirectory, 'texto.dcm'), 'Arquivo comum')
    await until(async () => (await readdir(dataDirectory)).includes(digest + '.dcm'))
    await stop()
    online = true
    start()
    await until(async () => (await status()).delivered === 1 && !(await readdir(dataDirectory)).includes(digest + '.dcm'))
    await writeFile(join(watchDirectory, 'copia.dcm'), image)
    await until(async () => (await status()).pending > 0)
    await until(async () => (await status()).pending === 0)
    assert.equal(manifests.length, 1)
    assert.deepEqual([manifests[0].unitId, manifests[0].hospitalIntake, manifests[0].sha256], [unitId, true, digest])
    assert.match(manifests[0].name, /^[a-f0-9-]{36}\.dcm$/)
    assert.deepEqual(Buffer.concat([parts.get(1), parts.get(2)]), image)
    assert.deepEqual(await readFile(original), image)
    assert.ok(!(await readdir(dataDirectory)).includes(digest + '.dcm'))
    assert.ok(requests.every(r => r.url.startsWith('/storage/') ? !r.auth : r.auth === 'Bearer ' + token))
  } finally {
    await stop()
    server.closeAllConnections()
    if (server.listening) await new Promise(resolve => server.close(resolve))
    assert.ok(resolve(root).startsWith(resolve(tmpdir()) + sep + 'climbe-desktop-'))
    await rm(root, { recursive: true, force: true })
  }
})
