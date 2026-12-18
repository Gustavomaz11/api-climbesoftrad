import { createHash, randomUUID } from 'node:crypto'
import request from 'supertest'
import { UploadSessionEntity } from '../src/database/entities/upload-session.entity'
import { ImageIngestionWorker } from '../src/modules/dicom/image-ingestion-worker.service'
import type { PriorStudy } from '../src/modules/exams/prior-studies.service'
import { authenticatedTestRequest } from './authenticated-test-request'
import { createOperationalDocumentsFixture, responseBody } from './operational-documents.fixture'
import { syntheticDicom, syntheticPdf } from './synthetic-documents'
import { syntheticSignature } from './synthetic-signature'

describe('Automatic previous DICOM studies after hospital submission', () => {
  let f: Awaited<ReturnType<typeof createOperationalDocumentsFixture>>
  let doctor: Awaited<ReturnType<typeof authenticatedTestRequest>>
  let older: string, recent: string, other: string, current: string
  const path = (id: string) => `/exams/${id}/prior-studies`
  const list = async (id: string) => responseBody<{ items: PriorStudy[] }>(
    await doctor('get', path(id)).set('X-Portal-Kind', 'sourad').expect(200)).items

  const submit = async (day: number, unitId: string, instances = 1) => {
    const root = '1.2.826.0.1.3680043.10.905.' + day
    for (let i = 0; i < instances; i++) {
      const bytes = syntheticDicom({ study: root, series: root + '.1', instance: root + '.1.' + (i + 1),
        date: '202610' + day, patient: 'P' + unitId.slice(0, 8) })
      const { id } = responseBody<{ id: string }>(await f.api('post', '/uploads').send({
        kind: 'DICOM', unitId, hospitalIntake: true, name: 'synthetic.dcm',
        contentType: 'application/dicom', sizeBytes: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'),
      }).expect(201))
      const upload = await f.database.getRepository(UploadSessionEntity).findOneByOrFail({ id })
      f.pending.get(upload.multipartId)!.parts.set(1, bytes)
      await f.api('post', `/uploads/${id}/complete`).expect(201)
      await f.app.get(ImageIngestionWorker).runBatch()
    }
    const intake = responseBody<Array<{ id: string; version: number; studyUid: string; fields: Record<string, unknown> }>>(
      await f.api('get', '/hospital/intakes').expect(200)).find(item => item.studyUid === root)!
    const fields = { ...intake.fields, patientName: 'Paciente Teste', country: 'Brasil', priority: 'ROTINA',
      performedAt: `2026-10-${day}T10:00:00-03:00` }
    return responseBody<{ examId: string }>(await f.api('post', `/hospital/intakes/${intake.id}/submit`)
      .send({ fields, expectedVersion: intake.version }).expect(201)).examId
  }

  beforeAll(async () => {
    f = await createOperationalDocumentsFixture()
    const account = responseBody<{ initialPassword: string }>(await f.api('post', '/physicians')
      .send({ email: 'prior-studies@integration.test', name: 'Médico Teste', crm: '58964/SE', allUnits: true }).expect(201))
    doctor = await authenticatedTestRequest(f.server, '58964/SE', account.initialPassword)
    await doctor('put', '/auth/password').send({ currentPassword: account.initialPassword,
      newPassword: 'Senha sintética anterior 2026!' }).expect(200)
    await doctor('post', '/physicians/me/signature').attach('signature', await syntheticSignature(),
      { filename: 'signature.png', contentType: 'image/png' }).expect(200)
    recent = await submit(12, f.unit)
    other = await submit(15, f.secondUnit)
    current = await submit(18, f.unit)
    older = await submit(10, f.unit, 2)
  }, 60000)
  afterAll(async () => { await f?.app.close() })

  it('counts studies once, groups by unit and orders by performance even for late imports', async () => {
    expect((await list(current)).map(s => [s.id, s.sameUnit])).toEqual([
      [recent, true], [older, true], [other, false],
    ])
    expect(await list(older)).toEqual([])
    expect((await list(recent)).map(s => s.id)).toEqual([older])
    const queue = responseBody<{ items: Array<{ id: string; priorExamCount: number }> }>(
      await doctor('get', '/exams').expect(200))
    expect(queue.items.find(s => s.id === current)?.priorExamCount).toBe(3)
    const zip = responseBody<{ path: string }>(await doctor('post', `/exams/${other}/images/download`).expect(201))
    await request(f.server).get('/api/v1' + zip.path).expect(200).expect('Content-Type', /zip/)
      .expect('Content-Disposition', 'attachment; filename="PACIENTE_TESTE.zip"')
  })

  it('shows the same prior studies and permits DICOM downloads from the management queue', async () => {
    const management = responseBody<{ items: Array<{ id: string; priorExamCount: number }> }>(
      await f.api('get', '/exam-queue').set('X-Portal-Kind', 'configuracoes').expect(200))
    expect(management.items.find(s => s.id === current)?.priorExamCount).toBe(3)
    const previous = responseBody<{ items: PriorStudy[] }>(
      await f.api('get', path(current)).set('X-Portal-Kind', 'configuracoes').expect(200))
    expect(previous.items.map(item => [item.id, item.sameUnit])).toEqual([
      [recent, true], [older, true], [other, false],
    ])
    const managementZip = responseBody<{ path: string }>(
      await f.api('post', `/exams/${other}/images/download`).set('X-Portal-Kind', 'configuracoes').expect(201))
    await request(f.server).get('/api/v1' + managementZip.path).expect(200).expect('Content-Type', /zip/)
  }, 15000)

  it('requires both full name and birth date, ignoring only case and whitespace', async () => {
    const lookup = async (patientName: string, birthDate = '1990-01-01') =>
      list((await f.exam({ patientName, birthDate, performedAt: '2026-10-11T13:00:00Z' })).id)
    expect(await lookup('Paciente')).toEqual([])
    expect(await lookup('Paciente Teste Silva')).toEqual([])
    expect(await lookup('Paciente Teste', '1990-01-02')).toEqual([])
    expect((await lookup('PACIENTE   TESTE')).map(s => s.id)).toEqual([older])
    const sameTime = await f.exam({ patientName: 'Paciente Teste', performedAt: '2026-10-10T13:00:00Z' })
    expect(await list(sameTime.id)).toEqual([])
  })

  it('enforces company, portal and unit boundaries in counts and results', async () => {
    const company = responseBody<{ id: string }>(await f.api('post', '/companies').send({ name: 'Outra Central' }).expect(201))
    await f.api('get', path(current), company.id).expect(404)
    await doctor('get', path(current)).set('X-Portal-Kind', 'hospital').expect(403)
    await doctor('get', path(current)).set('X-Unit-Id', f.secondUnit).expect(404)
    const restricted = responseBody<{ items: PriorStudy[] }>(await doctor('get', path(current))
      .set('X-Unit-Id', f.unit).expect(200))
    expect(restricted.items.map(s => s.id)).toEqual([recent, older])
    const queue = responseBody<{ items: Array<{ id: string; priorExamCount: number }> }>(
      await doctor('get', '/exams').set('X-Unit-Id', f.unit).expect(200))
    expect(queue.items.find(s => s.id === current)?.priorExamCount).toBe(2)
  })

  it('recomputes matches for each new exam, even with a separate patient record', async () => {
    const later = await f.exam({ patientName: 'Paciente Teste', unitId: f.secondUnit, performedAt: '2026-11-01T12:00:00Z' })
    const results = await list(later.id)
    expect(results.map(s => [s.id, s.sameUnit])).toEqual([
      [other, true], [current, false], [recent, false], [older, false],
    ])
    expect(results[0]).not.toHaveProperty('confirmation')
    expect(await f.database.query<unknown[]>('SELECT 1 FROM exam_comparatives WHERE exam_id=$1', [later.id])).toHaveLength(0)
  })

  it('removes incomplete downloads and combines available studies with requested files only', async () => {
    const count = async () => {
      const page = responseBody<{ items: Array<{ id: string; priorExamCount: number }> }>(
        await doctor('get', '/exams').query({ examDate: '2026-10-18' }).expect(200))
      return page.items.find(s => s.id === current)?.priorExamCount
    }
    const [file] = await f.database.query<Array<{ id: string }>>(
      "SELECT id FROM stored_objects WHERE exam_id=$1 AND status='STORED' LIMIT 1", [older])
    await f.database.query("UPDATE stored_objects SET status='UNREFERENCED' WHERE id=$1", [file!.id])
    expect((await list(current)).map(s => s.id)).toEqual([recent, other])
    expect(await count()).toBe(2)
    await f.database.query("UPDATE stored_objects SET status='STORED' WHERE id=$1", [file!.id])
    expect(await count()).toBe(3)

    const requestId = randomUUID()
    await doctor('post', `/exams/${current}/prior-exam-requests`).send({ requestId }).expect(201)
    const [intake] = await f.database.query<Array<{ id: string }>>('SELECT id FROM hospital_intakes WHERE exam_id=$1', [current])
    await f.api('post', `/hospital/intakes/${intake!.id}/prior-exam-requests/${requestId}/files`)
      .set('X-Portal-Kind', 'hospital').attach('file', await syntheticPdf(), 'anterior.pdf').expect(201)
    expect(await count()).toBe(4)
    expect(await list(current)).toHaveLength(3)
  }, 15000)
})
