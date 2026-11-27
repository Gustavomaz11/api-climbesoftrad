import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { validateConfig } from '../src/config.mjs'
import { deliverJob } from '../src/upload-client.mjs'

const configuration = { source: 'FOLDER', unitId: '00000000-0000-4000-8000-000000000001', token: 'x'.repeat(43), apiUrl: 'https://localhost:3443/api/v1', dataDirectory: resolve('test-spool'), watchDirectory: resolve('test-inbox'), requireTls: true }
test('Router requires HTTPS even on localhost and loads its protected configuration through stdin', () => {
  assert.throws(() => validateConfig({ ...configuration, apiUrl: 'http://localhost:3000/api/v1' }), /HTTPS_REQUIRED/)
  const moduleUrl = new URL('../src/config.mjs', import.meta.url).href
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `import { readConfig } from ${JSON.stringify(moduleUrl)}; const config=await readConfig(); console.log(JSON.stringify({unitId:config.unitId,requireTls:config.requireTls}))`], { input: JSON.stringify(configuration), env: { ...process.env, SOURAD_AGENT_CONFIG_STDIN: '1' }, encoding: 'utf8', windowsHide: true })
  assert.equal(child.status, 0, child.stderr)
  assert.deepEqual(JSON.parse(child.stdout), { unitId: configuration.unitId, requireTls: true })
  assert.ok(!child.stdout.includes(configuration.token))
})
test('Router refuses a plaintext multipart URL without transmitting image bytes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sourad-router-security-'))
  const originalFetch = globalThis.fetch, requests = []
  try {
    const path = join(root, 'synthetic.dcm'); await writeFile(path, Buffer.alloc(132))
    globalThis.fetch = async (url, options) => {
      requests.push({ url, method: options.method })
      return new Response(JSON.stringify(url.includes('/parts/') ? { url: 'http://unsafe.example/part' } : { id: 'test-session', status: 'UPLOADING', parts: [], partSize: 1024 }))
    }
    await assert.rejects(deliverJob(configuration, { id: 'synthetic', path, size_bytes: 132, sha256: 'a'.repeat(64) }, { update() {} }), /PART_HTTPS_REQUIRED/)
    assert.equal(requests.length, 2)
    assert.ok(requests.every(request => request.url.startsWith('https:') && request.method === 'POST'))
  } finally {
    globalThis.fetch = originalFetch
    assert.ok(resolve(root).startsWith(resolve(tmpdir()) + sep)); await rm(root, { recursive: true, force: true })
  }
})
