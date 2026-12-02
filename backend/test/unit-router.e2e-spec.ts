import { ConfigService } from '@nestjs/config'
import { createServer, type Server } from 'node:https'
import { existsSync, readFileSync } from 'node:fs'
import { spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { buffer } from 'node:stream/consumers'
import { setTimeout as delay } from 'node:timers/promises'
import type { RequestListener } from 'node:http'
import { mkdtemp, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { createHash, createPublicKey, randomUUID, verify } from 'node:crypto'
import request from 'supertest'
import { createOperationalDocumentsFixture, responseBody } from './operational-documents.fixture'
import { authenticatedTestRequest } from './authenticated-test-request'
import { RouterMsiService } from '../src/modules/router/router-msi.service'
import { RouterZipService } from '../src/modules/router/router-zip.service'
import { RouterReviewService } from '../src/modules/router/router-review.service'
import { R2MultipartStorage } from '../src/modules/file-validation/r2-multipart-storage.service'
import { ImageIngestionWorker } from '../src/modules/dicom/image-ingestion-worker.service'
import { syntheticDicom } from './synthetic-documents'

describe('Company units and scoped Windows Router provisioning', () => {
  let f: Awaited<ReturnType<typeof createOperationalDocumentsFixture>>, root: string, secure: Server, certificate: Buffer
  let unitId: string, config: ConfigService
  const deviceId = randomUUID()
  const company = { name: 'Hospital Router de Teste', cnpj: '37335118000180', legalName: 'Empresa Router de Teste', tradeName: 'Hospital Router de Teste', internalIdentifier: 'INTERNO-123', uf: 'SE',
    address: { zipCode: '49000000', street: 'Rua de Teste', number: '10', neighborhood: 'Centro', city: 'Aracaju' }, contactPhone: '79999999999', contactEmail: 'router@example.test' }
  beforeAll(async () => {
    jest.spyOn(RouterMsiService.prototype, 'build').mockImplementation(async (directory, unit) => {
      const body = await readFile(join(directory, 'router.profile.json'))
      const footer = Buffer.alloc(12); footer.write('CSRTR001', 0, 'ascii'); footer.writeUInt32LE(body.length, 8)
      await writeFile(join(directory, `Router-${unit}.msi`), Buffer.concat([Buffer.from('test packager'), body, footer]))
    })
    f = await createOperationalDocumentsFixture(); config = f.app.get(ConfigService)
    root = await mkdtemp(join(tmpdir(), 'sourad-router-test-')); await mkdir(join(root, 'base'))
    await writeFile(join(root, 'base', 'ClimbeSoftRadRouterSetup.exe'), Buffer.concat([Buffer.from('MZ'), Buffer.alloc(2048)]))
    await writeFile(join(root, 'base', 'router.payload.zip'), Buffer.from('synthetic runtime'))
    const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
    const publicKey = createPublicKey(readFileSync(config.getOrThrow<string>('JWT_PUBLIC_KEY_PATH')))
    await writeFile(join(root, 'base', 'router.release.json'), JSON.stringify({
      routerVersion: '0.6.0',
      templateSha256: digest(await readFile(join(root, 'base', 'ClimbeSoftRadRouterSetup.exe'))),
      payloadSha256: digest(await readFile(join(root, 'base', 'router.payload.zip'))),
      signingKeySha256: digest(publicKey.export({ type: 'spki', format: 'der' })),
    }))
    config.set('ROUTER_INSTALLER_ROOT', root); config.set('ROUTER_PUBLIC_API_URL', 'https://localhost:3443/api/v1'); config.set('ROUTER_INSTALLER_FORMAT', 'msi')
    certificate = await readFile(resolve('secrets/router-local.crt'))
    const application = f.app.getHttpAdapter().getInstance() as RequestListener
    secure = createServer({ cert: certificate, key: await readFile(resolve('secrets/router-local.key')) }, (req, res) => {
      // Local HTTPS stand-in for the presigned object-storage URL used by the real agent.
      const part = req.method === 'PUT' && /^\/fixture-parts\/([0-9a-f]{24})\/([1-9]\d*)$/.exec(req.url ?? '')
      if (!part) { void application(req, res); return }
      const upload = f.pending.get(part[1]!)
      if (!upload) { res.writeHead(404).end(); return }
      void buffer(req).then(bytes => {
        upload.parts.set(Number(part[2]), bytes)
        res.writeHead(200).end()
      }).catch(() => res.destroy())
    })
    await new Promise<void>(resolve => secure.listen(0, '127.0.0.1', resolve))
  }, 45000)
  afterAll(async () => {
    if (secure) await new Promise<void>((resolve, reject) => secure.close(error => error ? reject(error) : resolve()))
    await f?.app.close()
    jest.restoreAllMocks()
    if (root) { if (!resolve(root).startsWith(resolve(tmpdir()) + sep)) throw new Error('Unsafe cleanup path'); await rm(root, { recursive: true, force: true }) }
  })
  const decode = (bytes: Buffer) => {
    if (bytes.readUInt32LE(0) === 0x04034b50) {
      const entries = zipEntries(bytes)
      const envelope = JSON.parse(entries['router.profile.json']!.toString()) as { payload: string; signature: string }
      expect(verify('RSA-SHA256', Buffer.from(envelope.payload, 'base64'), readFileSync(config.getOrThrow<string>('JWT_PUBLIC_KEY_PATH')), Buffer.from(envelope.signature, 'base64'))).toBe(true)
      return JSON.parse(Buffer.from(envelope.payload, 'base64').toString()) as { unitId: string; ticketId: string; activationCode: string; internalIdentifier: string; apiUrl: string }
    }
    const length = bytes.readUInt32LE(bytes.length - 4)
    expect(bytes.subarray(-12, -4).toString()).toBe('CSRTR001')
    const envelope = JSON.parse(bytes.subarray(bytes.length - 12 - length, -12).toString()) as { payload: string; signature: string }
    expect(verify('RSA-SHA256', Buffer.from(envelope.payload, 'base64'), readFileSync(config.getOrThrow<string>('JWT_PUBLIC_KEY_PATH')), Buffer.from(envelope.signature, 'base64'))).toBe(true)
    return JSON.parse(Buffer.from(envelope.payload, 'base64').toString()) as { unitId: string; ticketId: string; activationCode: string; internalIdentifier: string; apiUrl: string }
  }
  const zipEntries = (bytes: Buffer) => {
    const end = bytes.length - 22
    expect(bytes.readUInt32LE(end)).toBe(0x06054b50)
    let offset = bytes.readUInt32LE(end + 16)
    const entries: Record<string, Buffer> = {}
    for (let i = 0; i < bytes.readUInt16LE(end + 10); i++) {
      expect(bytes.readUInt32LE(offset)).toBe(0x02014b50)
      expect(bytes.readUInt16LE(offset + 10)).toBe(0) // Stored entries preserve the already compressed runtime.
      const length = bytes.readUInt16LE(offset + 28), local = bytes.readUInt32LE(offset + 42)
      const name = bytes.subarray(offset + 46, offset + 46 + length).toString()
      const data = local + 30 + bytes.readUInt16LE(local + 26) + bytes.readUInt16LE(local + 28)
      entries[name] = bytes.subarray(data, data + bytes.readUInt32LE(offset + 20))
      offset += 46 + length + bytes.readUInt16LE(offset + 30) + bytes.readUInt16LE(offset + 32)
    }
    return entries
  }
  const unitMember = async (unit: string, portal: 'configuracoes' | 'hospital' | 'sourad', roleCode: 'HOSPITAL' | 'ADMINISTRATOR' = 'HOSPITAL') => {
    const roles = responseBody<Array<{ id: string; code: string }>>(await f.api('get', '/access-control/roles').expect(200))
    const email = `router-${randomUUID()}@example.test`
    const account = responseBody<{ initialPassword: string }>(await f.api('post', '/company-memberships').send({
      fullName: 'Operador de teste', email, roleId: roles.find(role => role.code === roleCode)!.id,
      allUnits: false, unitIds: [unit], allowedPortals: [portal],
    }).expect(201))
    const api = await authenticatedTestRequest(f.server, email, account.initialPassword)
    await api('put', '/auth/password').send({ currentPassword: account.initialPassword, newPassword: 'Senha sintetica do operador 2026!' }).expect(200)
    return api
  }
  const download = async (targetUnit = unitId, actor: Awaited<ReturnType<typeof authenticatedTestRequest>> = f.api) => {
    const response = await actor('post', `/hospital-units/${targetUnit}/router-installer`).set('X-Portal-Kind', 'configuracoes').buffer(true).parse((res, callback) => {
      const chunks: Buffer[] = []; res.on('data', (chunk: Buffer) => chunks.push(chunk)); res.on('end', () => callback(null, Buffer.concat(chunks)))
    }).expect(201)
    expect(response.headers['cache-control']).toContain('no-store')
    return decode(response.body as Buffer)
  }
  const activate = (ticket: { ticketId: string; activationCode: string }, device = deviceId) => request(secure).post('/api/v1/router/activate').ca(certificate).send({ ticketId: ticket.ticketId, activationCode: ticket.activationCode, deviceId: device })
  it('persists company data, prepares its installer, and uses the internal identifier in the central queue', async () => {
    config.set('NODE_ENV', 'development')
    try { unitId = responseBody<{ id: string }>(await f.api('post', '/hospital-units').send(company).expect(201)).id }
    finally { config.set('NODE_ENV', 'test') }
    const rows = responseBody<Array<{ id: string; internalIdentifier: string; router: { status: string } }>>(await f.api('get', '/hospital-units/admin').expect(200))
    expect(rows.find(unit => unit.id === unitId)).toMatchObject({ internalIdentifier: 'INTERNO-123', router: { status: 'NOT_INSTALLED' } })
    const folders = await readdir(join(root, unitId)); expect(folders).toHaveLength(1)
    const installer = await readFile(join(root, unitId, folders[0]!, `Router-${unitId}.msi`))
    expect(decode(installer)).toMatchObject({ unitId, internalIdentifier: 'INTERNO-123', apiUrl: 'https://localhost:3443/api/v1' })
    await f.exam({ unitId })
    const exams = responseBody<{ items: Array<{ unit: string; unitName: string }> }>(await f.api('get', '/exams').expect(200))
    expect(exams.items.some(exam => exam.unit === 'INTERNO-123' && exam.unitName === company.name)).toBe(true)
    await f.api('post', '/hospital-units').send({ ...company, name: 'CNPJ inválido', cnpj: '37335118000181' }).expect(400)
  })
  it('restricts installer download and forbids activation over plaintext HTTP', async () => {
    await f.api('post', `/hospital-units/${unitId}/router-installer`).set('X-Unit-Id', f.secondUnit).expect(404)
    const ticket = await download()
    await request(f.server).post('/api/v1/router/activate').send({ ticketId: ticket.ticketId, activationCode: ticket.activationCode, deviceId }).expect(403)
  })
  it('only issues installers to management portal members and only for their authorized units', async () => {
    const management = await unitMember(unitId, 'configuracoes')
    const hospital = await unitMember(unitId, 'hospital', 'ADMINISTRATOR')
    const reporting = await unitMember(unitId, 'sourad', 'ADMINISTRATOR')
    const own = `/hospital-units/${unitId}/router-installer`
    const other = `/hospital-units/${f.secondUnit}/router-installer`
    const before = await f.database.query<unknown[]>('SELECT id FROM router_installer_tickets')
    await management('get', own).set('X-Portal-Kind', 'configuracoes').expect(200, { available: true })
    await management('post', '/hospital-units').set('X-Portal-Kind', 'configuracoes').send({ name: 'Sem permissão de cadastro' }).expect(403)
    for (const method of ['get', 'post'] as const) {
      await request(f.server)[method]('/api/v1' + own).expect(401)
      await management(method, other).set('X-Portal-Kind', 'configuracoes').expect(404)
      await hospital(method, own).expect(403)
      await hospital(method, own).set('X-Portal-Kind', 'hospital').expect(403)
      await hospital(method, own).set('X-Portal-Kind', 'configuracoes').expect(403)
      await reporting(method, own).expect(403)
      await f.api(method, own).set('X-Portal-Kind', 'hospital').expect(403)
      await hospital(method, `/hospital/units/${unitId}/router-installer`).set('X-Portal-Kind', 'hospital').expect(404)
    }
    expect(await f.database.query<unknown[]>('SELECT id FROM router_installer_tickets')).toHaveLength(before.length)
    expect(await download(unitId, management)).toMatchObject({ unitId, internalIdentifier: 'INTERNO-123' })
  })
  it('keeps a new unit usable when the release is missing and offers download when it becomes available', async () => {
    const template = join(root, 'base', 'ClimbeSoftRadRouterSetup.exe')
    let newUnit: string
    await rename(template, template + '.test')
    try {
      config.set('NODE_ENV', 'development')
      newUnit = responseBody<{ id: string }>(await f.api('post', '/hospital-units').send({ ...company, name: 'Hospital sem pacote', cnpj: '11222333000181' }).expect(201)).id
      const path = `/hospital-units/${newUnit}/router-installer`
      await f.api('get', path).expect(200, { available: false })
      await f.api('post', path).expect(503)
    } finally {
      config.set('NODE_ENV', 'test')
      await rename(template + '.test', template)
    }
    await f.api('get', `/hospital-units/${newUnit}/router-installer`).expect(200, { available: true })
    expect(await download(newUnit)).toMatchObject({ unitId: newUnit })
  })
  it('lets only management download the setup assistant and checks current unit access on each lookup', async () => {
    const management = await unitMember(unitId, 'configuracoes')
    const hospital = await unitMember(unitId, 'hospital', 'ADMINISTRATOR')
    const reporting = await unitMember(unitId, 'sourad', 'ADMINISTRATOR')
    const path = '/router-setup/codes'
    const fixture = Buffer.from('MZ synthetic configuration assistant')
    const asset = join(root, 'assistant.b64')
    await writeFile(asset, fixture.toString('base64'))
    config.set('ROUTER_SETUP_ASSISTANT_PATH', asset)
    for (const [method, route] of [['get', '/router-setup/assistant'], ['post', path]] as const) {
      await request(f.server)[method]('/api/v1' + route).expect(401)
      await hospital(method, route).set('X-Portal-Kind', 'configuracoes').expect(403)
      await reporting(method, route).set('X-Portal-Kind', 'sourad').expect(403)
      await f.api(method, route).set('X-Portal-Kind', 'hospital').expect(403)
    }
    const assistant = await management('get', '/router-setup/assistant').set('X-Portal-Kind', 'configuracoes').expect(200)
    expect(assistant.headers['content-type']).toContain('application/octet-stream')
    expect(assistant.headers['cache-control']).toContain('no-store')
    expect(assistant.body as Buffer).toEqual(fixture)
    const { code } = responseBody<{ code: string }>(await management('post', path).set('X-Portal-Kind', 'configuracoes').expect(201))
    const lookup = (value: string) => request(secure).post('/api/v1/router/setup/units').ca(certificate).send({ code: value })
    const fullScope = responseBody<{ code: string }>(await f.api('post', path).set('X-Portal-Kind', 'configuracoes').expect(201))
    const options = responseBody<{ units: { id: string; name: string }[] }>(await lookup(fullScope.code).expect(200))
    expect(options.units.map(unit => unit.id)).toEqual(expect.arrayContaining([unitId, f.secondUnit]))
    await request(f.server).post('/api/v1/router/setup/units').send({ code }).expect(403)
    const digest = createHash('sha256').update(code.replaceAll('-', '')).digest('hex')
    const [grant] = await f.database.query<Array<{user_id: string}>>('SELECT user_id FROM router_setup_codes WHERE code_hash=$1', [digest])
    await lookup(code.toLowerCase()).expect(200, { units: [{ id: unitId, name: company.name }] })
    await f.database.query('UPDATE company_memberships SET active=false WHERE user_id=$1', [grant!.user_id])
    await lookup(code).expect(401)
    await f.database.query('UPDATE company_memberships SET active=true WHERE user_id=$1', [grant!.user_id])
    await f.database.query('UPDATE router_setup_codes SET expires_at=now() WHERE code_hash=$1', [digest])
    await lookup(code).expect(401)
    await lookup('0000-0000-0000-0000-0000').expect(401)
  })
  it('activates once per device, encrypts credentials, isolates hospitals, and reports online/offline', async () => {
    const ticket = await download()
    const activated = responseBody<{ token: string; installationId: string; unitId: string }>(await activate(ticket).expect(201))
    expect(activated.unitId).toBe(unitId); expect(activated.token).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(responseBody<{ token: string }>(await activate(ticket).expect(201)).token).toBe(activated.token)
    await activate(ticket, randomUUID()).expect(401)
    const [stored] = await f.database.query<Array<{ encrypted_token: string }>>('SELECT encrypted_token FROM router_installations WHERE id=$1', [activated.installationId])
    expect(stored!.encrypted_token).not.toContain(activated.token)
    const heartbeat = { version: '0.5.0', pending: 0, failed: 0, freeBytes: 10000000000 }
    await request(f.server).post('/api/v1/dicom-agent/heartbeat').set('Authorization', 'Bearer ' + activated.token).send(heartbeat).expect(403)
    await request(secure).post('/api/v1/dicom-agent/heartbeat').ca(certificate).set('Authorization', 'Bearer ' + activated.token).send(heartbeat).expect(201)
    const units = responseBody<Array<{ id: string; router: { status: string; installed: number } }>>(await f.api('get', '/hospital-units/admin').expect(200))
    expect(units.find(unit => unit.id === unitId)?.router).toMatchObject({ status: 'ONLINE', installed: 1 })
    await request(secure).post('/api/v1/dicom-agent/uploads').ca(certificate).set('Authorization', 'Bearer ' + activated.token).send({ kind: 'DICOM', unitId: f.secondUnit, name: 'synthetic.dcm', contentType: 'application/dicom', sizeBytes: 132, sha256: 'a'.repeat(64) }).expect(400)
    await f.database.query("UPDATE dicom_sources SET last_seen_at=now()-interval '120 seconds' WHERE id=(SELECT source_id FROM router_installations WHERE id=$1)", [activated.installationId])
    const offline = responseBody<Array<{ id: string; router: { status: string } }>>(await f.api('get', '/hospital-units/admin').expect(200))
    expect(offline.find(unit => unit.id === unitId)?.router.status).toBe('OFFLINE')
    const reinstalled = responseBody<{ token: string; installationId: string }>(await activate(await download()).expect(201))
    expect(reinstalled.installationId).toBe(activated.installationId); expect(reinstalled.token).not.toBe(activated.token)
    await request(secure).post('/api/v1/dicom-agent/heartbeat').ca(certificate).set('Authorization', 'Bearer ' + activated.token).send(heartbeat).expect(401)
    await f.database.query("UPDATE router_installer_tickets SET expires_at=now()-interval '1 minute' WHERE id=$1", [ticket.ticketId])
    await activate(ticket).expect(401)
  })
  it('keeps the same verified release in a per-unit ZIP during a release update', async () => {
    const template = await readFile(join(root, 'base', 'ClimbeSoftRadRouterSetup.exe'))
    const payload = await readFile(join(root, 'base', 'router.payload.zip'))
    const releasePath = join(root, 'base', 'router.release.json')
    const release = await readFile(releasePath, 'utf8')
    const msiCompiler = jest.spyOn(RouterMsiService.prototype, 'build')
    const calls = msiCompiler.mock.calls.length
    const zip = f.app.get(RouterZipService)
    const build = zip.build.bind(zip)
    const releaseUpdate = jest.spyOn(zip, 'build').mockImplementationOnce(async (...args) => {
      // The originally validated fixture is no longer at its published path.
      try {
        await writeFile(join(root, 'base', 'ClimbeSoftRadRouterSetup.exe'), 'next synthetic template')
        await writeFile(join(root, 'base', 'router.payload.zip'), 'next synthetic payload')
        return await build(...args)
      } finally {
        await writeFile(join(root, 'base', 'ClimbeSoftRadRouterSetup.exe'), template)
        await writeFile(join(root, 'base', 'router.payload.zip'), payload)
      }
    })
    config.set('ROUTER_INSTALLER_FORMAT', 'zip')
    try {
      const response = await f.api('post', `/hospital-units/${unitId}/router-installer`).buffer(true).parse((res, callback) => {
        const chunks: Buffer[] = []; res.on('data', (chunk: Buffer) => chunks.push(chunk)); res.on('end', () => callback(null, Buffer.concat(chunks)))
      }).expect(201)
      expect(response.headers['content-type']).toContain('application/zip')
      expect(response.headers['content-disposition']).toContain(`Router-${unitId}.zip`)
      const entries = zipEntries(response.body as Buffer)
      expect(Object.keys(entries).sort()).toEqual(['ClimbeSoftRadRouterSetup.exe','LEIA-ME.txt','router.payload.zip','router.profile.json'].sort())
      expect(entries['ClimbeSoftRadRouterSetup.exe']).toEqual(template)
      expect(entries['router.payload.zip']).toEqual(payload)
      const manifest = decode(response.body as Buffer)
      expect(manifest).toMatchObject({ unitId, internalIdentifier: 'INTERNO-123', installerFormat: 'zip',
        templateSha256: createHash('sha256').update(entries['ClimbeSoftRadRouterSetup.exe']!).digest('hex'),
        payloadSha256: createHash('sha256').update(entries['router.payload.zip']!).digest('hex') })
      expect(msiCompiler).toHaveBeenCalledTimes(calls)
      await activate(manifest, randomUUID()).expect(201)
      const before = await f.database.query<unknown[]>('SELECT id FROM router_installer_tickets')
      await writeFile(releasePath, JSON.stringify({ ...JSON.parse(release) as Record<string, unknown>, signingKeySha256: '0'.repeat(64) }))
      await f.api('get', `/hospital-units/${unitId}/router-installer`).expect(200, { available: false })
      await f.api('post', `/hospital-units/${unitId}/router-installer`).expect(503)
      expect(await f.database.query<unknown[]>('SELECT id FROM router_installer_tickets')).toHaveLength(before.length)
    } finally {
      releaseUpdate.mockRestore()
      await writeFile(releasePath, release)
      config.set('ROUTER_INSTALLER_FORMAT', 'msi')
    }
  })
  it('sends folder DICOMs to their hospital and publishes the exam only after hospital confirmation', async () => {
    const baseUrl = `https://127.0.0.1:${(secure.address() as AddressInfo).port}`
    const previousUrl = config.getOrThrow<string>('ROUTER_PUBLIC_API_URL')
    const previousFormat = config.getOrThrow<string>('ROUTER_INSTALLER_FORMAT')
    const watchDirectory = join(root, 'inbox'), dataDirectory = join(root, 'queue')
    const storage = f.app.get(R2MultipartStorage)
    const signPart = jest.spyOn(storage, 'signPart').mockImplementation((_key, id, number) =>
      Promise.resolve(`${baseUrl}/fixture-parts/${id}/${number}`))
    let child: ChildProcess | undefined, closed: Promise<unknown> | undefined
    const until = async (condition: () => Promise<boolean>, stage: string) => {
      const deadline = Date.now() + 25000
      while (Date.now() < deadline) {
        if (child?.exitCode !== null || child.signalCode) throw new Error('Router agent stopped during ' + stage)
        if (await condition()) return
        await delay(500)
      }
      throw new Error('Timed out waiting for ' + stage)
    }
    try {
      config.set('ROUTER_PUBLIC_API_URL', baseUrl + '/api/v1')
      config.set('ROUTER_INSTALLER_FORMAT', 'zip')
      const hospital = await unitMember(f.unit, 'hospital')
      const manifest = await download(f.unit)
      const installation = responseBody<{ token: string; installationId: string; unitId: string }>(
        await activate(manifest, randomUUID()).expect(201))
      await mkdir(watchDirectory)
      child = spawn(process.execPath, [resolve(__dirname, '../../agent/src/service.mjs')], {
        windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'],
        env: { SystemRoot: process.env.SystemRoot, SOURAD_AGENT_CONFIG_STDIN: '1', NODE_EXTRA_CA_CERTS: resolve('secrets/router-local.crt') },
      })
      closed = once(child, 'close')
      child.stdin!.end(JSON.stringify({ source: 'FOLDER', apiUrl: manifest.apiUrl, unitId: installation.unitId,
        token: installation.token, routerInstallationId: installation.installationId, requireTls: true,
        watchDirectory, dataDirectory, pollSeconds: 1, stableSeconds: 1 }))
      await until(() => Promise.resolve(existsSync(join(dataDirectory, 'status.json'))), 'first heartbeat')
      const units = responseBody<Array<{ id: string; router: { status: string } }>>(
        await f.api('get', '/hospital-units/admin').expect(200))
      expect(units.find(row => row.id === f.unit)?.router.status).toBe('ONLINE')

      const images = [1, 2].map(index => syntheticDicom({ institution: 'Hospital Sintetico', instance: `1.2.826.0.1.3680043.10.2026.${index}` }))
      for (const [index, bytes] of images.entries()) await writeFile(join(watchDirectory, `${index}.dcm`), bytes)
      type Draft = { id: string; unitId: string; status: string; receipt: { validated: number }; fileCount: number }
      let draft: Draft | undefined
      await until(async () => {
        await f.app.get(ImageIngestionWorker).runBatch()
        const rows = responseBody<Draft[]>(await hospital('get', '/hospital/intakes').set('X-Portal-Kind', 'hospital').expect(200))
        draft = rows.find(row => row.unitId === f.unit)
        return draft?.status === 'DRAFT' && draft.receipt.validated === images.length
      }, 'completed hospital reception')
      expect(draft).toMatchObject({ fileCount: 2, examId: null, fields: { institutionName: 'Hospital Sintetico' },
        receipt: { expected: 2, validated: 2, receiving: false } })
      await f.api('get', `/hospital/intakes/${draft!.id}`).set('X-Unit-Id', f.secondUnit).expect(404)
      const intakePath = `/hospital/intakes/${draft!.id}`
      const review = responseBody<{ version: number; fields: Record<string, unknown>; examId: string | null }>(
        await hospital('get', intakePath).set('X-Portal-Kind', 'hospital').expect(200))
      expect(review.examId).toBeNull()
      const submission = responseBody<{ examId: string; status: string }>(
        await hospital('post', intakePath + '/submit').set('X-Portal-Kind', 'hospital').send({
          expectedVersion: review.version,
          fields: { ...review.fields, country: 'Brasil', priority: 'ROTINA', performedAt: '2026-11-10T10:00:00-03:00' },
        }).expect(201))
      expect(submission.status).toBe('SUBMITTED')
      const central = responseBody<{ items: Array<{ id: string }> }>(await f.api('get', '/exams').set('X-Portal-Kind', 'sourad').expect(200))
      expect(central.items.some(exam => exam.id === submission.examId)).toBe(true)
      for (const [index, bytes] of images.entries()) expect(await readFile(join(watchDirectory, `${index}.dcm`))).toEqual(bytes)
    } finally {
      if (child && child.exitCode === null && !child.signalCode) child.kill()
      await closed
      signPart.mockRestore()
      config.set('ROUTER_PUBLIC_API_URL', previousUrl)
      config.set('ROUTER_INSTALLER_FORMAT', previousFormat)
    }
  }, 65000)
  it('enrolls independent review-only devices with one management package and keeps their credentials out of uploads', async () => {
    const review = f.app.get(RouterReviewService)
    const template = Buffer.from('MZ synthetic review installer')
    const read = jest.spyOn(review, 'setup').mockResolvedValue(template)
    config.set('ROUTER_REVIEW_INSTALLER_SHA256', createHash('sha256').update(template).digest('hex'))
    const path = `/hospital-units/${f.unit}/router-installer`
    try {
      await f.api('get', path).set('X-Portal-Kind', 'configuracoes').expect(200, { available: true, mode: 'review' })
      const hospital = await unitMember(f.unit, 'hospital')
      await hospital('post', path).set('X-Portal-Kind', 'hospital').expect(403)
      const pkg = await f.api('post', path).set('X-Portal-Kind','configuracoes').buffer(true).parse((res, cb) => {
        const chunks: Buffer[] = []; res.on('data', (c: Buffer) => chunks.push(c)); res.on('end', () => cb(null, Buffer.concat(chunks)))
      }).expect(201)
      const contents = zipEntries(pkg.body as Buffer)
      expect(Object.keys(contents).sort()).toEqual(['ClimbeSoftRadRouterSetup.exe','LEIA-ME.txt','router.profile.json'])
      expect(contents['ClimbeSoftRadRouterSetup.exe']).toEqual(template)
      const profile = JSON.parse(contents['router.profile.json']!.toString()) as { payload: string; signature: string }
      const enroll = (deviceId: string, credential: string, p = profile) => request(secure).post('/api/v1/router/review/enroll')
        .ca(certificate).send({ profile: p, deviceId, credential })
      const first = randomUUID(), second = randomUUID(), tokenA='rv1_'+ 'a'.repeat(43), tokenB='rv1_'+ 'b'.repeat(43)
      await enroll(first, tokenA).expect(200)
      await enroll(first, tokenA).expect(200)
      await enroll(second, tokenB).expect(200)
      await enroll(first, 'rv1_'+'c'.repeat(43)).expect(403)
      await enroll(randomUUID(), 'rv1_'+'d'.repeat(43), {...profile,payload:Buffer.from('{}').toString('base64')}).expect(401)
      await request(secure).post('/api/v1/router/review/heartbeat').ca(certificate).set('Authorization','Bearer '+tokenA).expect(204)
      await request(secure).post('/api/v1/dicom-agent/uploads').ca(certificate).set('Authorization','Bearer '+tokenA).send({}).expect(401)
      expect(await f.database.query('SELECT device_id FROM router_review_devices WHERE unit_id=$1',[f.unit])).toHaveLength(2)
    } finally { read.mockRestore(); config.set('ROUTER_REVIEW_INSTALLER_SHA256','') }
  })
})
