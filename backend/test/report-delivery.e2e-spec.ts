import { randomUUID } from 'node:crypto'
import { createWorkflowFixture } from './workflow.fixture'
import { authenticatedTestRequest } from './authenticated-test-request'
import { responseBody } from './operational-documents.fixture'
import { initialCompanyId } from '../src/database/migrations/schema/legacy-company-mapping'
import { OperationalAuditService } from '../src/modules/companies/operational-audit.service'
import { syntheticSignature } from './synthetic-signature'
import { syntheticDicom, syntheticPdf } from './synthetic-documents'
import { getStorageToken } from '@nestjs/throttler'
import { ReportDeliveryService } from '../src/modules/exams/report-delivery.service'
import { ReportSessionStore } from '../src/modules/exam-workflow/report-session-store.service'

describe('Doctor completion and automatic return to the origin hospital', () => {
  let f: Awaited<ReturnType<typeof createWorkflowFixture>>
  let doctor: Awaited<ReturnType<typeof authenticatedTestRequest>>
  let hospital: Awaited<ReturnType<typeof authenticatedTestRequest>>
  let signatureId: string
  let secondDoctor: Awaited<ReturnType<typeof authenticatedTestRequest>>
  let doctorId: string
  let secondSignatureId:string
  const clientId=randomUUID()
  const content = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Laudo sintético concluído para teste de entrega.' }] }] }
  beforeAll(async () => {
    f = await createWorkflowFixture()
    const physician = responseBody<{ initialPassword: string }>(await f.api('post', '/physicians').send({ email: 'doctor-87654se@integration.test', name: 'Médico sintético', crm: '87654/SE', allUnits: true }).expect(201))
    doctor = await authenticatedTestRequest(f.server, '87654/SE', physician.initialPassword)
    await doctor('put', '/auth/password').send({ currentPassword: physician.initialPassword, newPassword: 'Senha sintética de laudos 2026!' }).expect(200)
    signatureId = responseBody<{ signature: { id: string } }>(await doctor('post', '/physicians/me/signature').attach('signature', await syntheticSignature(), { filename: 'signature.png', contentType: 'image/png' }).expect(200)).signature.id
    doctorId = (await f.database.query<Array<{ user_id: string }>>('SELECT user_id FROM physicians WHERE crm=$1', ['87654/SE']))[0]!.user_id
    const second = responseBody<{ initialPassword: string }>(await f.api('post', '/physicians').send({ email: 'second-doctor@integration.test', name: 'Segundo médico sintético', crm: '87655/SE', allUnits: true }).expect(201))
    secondDoctor = await authenticatedTestRequest(f.server, '87655/SE', second.initialPassword)
    await secondDoctor('put', '/auth/password').send({ currentPassword: second.initialPassword, newPassword: 'Outra senha sintética de laudos 2026!' }).expect(200)
    secondSignatureId=responseBody<{signature:{id:string}}>(await secondDoctor('post', '/physicians/me/signature').attach('signature', await syntheticSignature(), { filename: 'signature.png', contentType: 'image/png' }).expect(200)).signature.id
    const roles = responseBody<Array<{ id: string; code: string }>>(await f.api('get', '/access-control/roles').expect(200))
    const account = responseBody<{ initialPassword: string }>(await f.api('post', '/company-memberships').send({ email: 'results@hospital.example.test', fullName: 'Hospital sintético', roleId: roles.find(r => r.code === 'HOSPITAL')!.id, allUnits: false, unitIds: [f.unit] }).expect(201))
    hospital = await authenticatedTestRequest(f.server, 'results@hospital.example.test', account.initialPassword)
    await hospital('put', '/auth/password').send({ currentPassword: account.initialPassword, newPassword: 'Senha sintética do hospital 2026!' }).expect(200)
  }, 45000)
  afterAll(async () => { await f?.app.close() })
  beforeEach(() => {
    // Each business-flow case has its own rate-limit window; production limits remain unchanged.
    const storage = f.app.get<{ onApplicationShutdown: () => void; storage: Map<string, unknown> }>(getStorageToken())
    storage.onApplicationShutdown()
    storage.storage.clear()
  })
  const prepared = async (originUnit?: string, beforePrepare?: (id: string) => Promise<void>, originCompany = initialCompanyId) => {
    const exam = await f.exam()
    await beforePrepare?.(exam.id)
    await f.prepare(exam.id)
    await doctor('post', `/exams/${exam.id}/workflow/start`).send({ expectedVersion: (await f.current(exam.id)).exam.workflowVersion, reason: 'Médico iniciou a elaboração' }).expect(201)
    await doctor('put', `/exams/${exam.id}/report/presence/${clientId}`).expect(200)
    await f.database.query(`INSERT INTO hospital_intakes(company_id,unit_id,study_uid,identity_hash,status,exam_id,recipient_company_id,recipient_unit_id)
      VALUES($1,$2,$3,$4,'SUBMITTED',$5,$7,$6)`, [originCompany, originUnit ?? f.unit, 'qa.' + randomUUID(), randomUUID(), exam.id, f.unit, initialCompanyId])
    return exam.id
  }
  const finalize = async (id: string, deliveryHash?: string | null) => {
    await doctor('put', `/exams/${id}/report/presence/${clientId}`).expect(200)
    const saved = responseBody<{ contentHash: string }>(await doctor('put', `/exams/${id}/report`).send({ clientId,content }).expect(200))
    const version = responseBody<{ workflowVersion: number }>(await doctor('get', `/exams/${id}/workflow-status`).expect(200)).workflowVersion
    return doctor('post', `/exams/${id}/report/finalize`).send({ clientId,signatureId, expectedVersion: version, contentHash: saved.contentHash, deliveryHash })
  }
  // Recreate the interval between signature and manual send in the pre-automation system.
  const legacyCompletion = async (id: string) => {
    const legacy = jest.spyOn(f.app.get(ReportDeliveryService), 'deliverLocked').mockImplementationOnce((_exam, row) => Promise.resolve(row))
    try {
      const response = await finalize(id)
      expect(response.status).toBe(201)
      return responseBody<{ id: string }>(response)
    } finally { legacy.mockRestore() }
  }
  const myReports = async (api: typeof doctor, search = '') =>
    responseBody<{ total: number; items: { examId: string; id: string; version: number; sentAt: string | null }[] }>(
      await api('get', '/reports/mine').set('X-Portal-Kind', 'sourad').query({ search, pageSize: 50 }).expect(200))
  const intakeFor = async (id: string) =>
    responseBody<Array<{ id: string; examId: string; report: unknown }>>(await hospital('get', '/hospital/intakes').expect(200))
      .find(row => row.examId === id)
  it('rejects nonmedical completion and reports whose elaboration has not started', async () => {
    const id = (await f.exam()).id
    await f.api('post', `/exams/${id}/report/finalize`).send({ clientId,signatureId, expectedVersion: 1, contentHash: 'a'.repeat(64) }).expect(403)
    await doctor('put', `/exams/${id}/report`).send({ clientId,content }).expect(409)
    await doctor('post', `/exams/${id}/report/finalize`).send({ clientId,signatureId, expectedVersion: 1, contentHash: 'a'.repeat(64) }).expect(409)
  })
  it('delivers a doctor’s prior-exam requests and observations only to the sending hospital and unit', async () => {
    const patientName = 'Paciente de comparação ' + randomUUID()
    const studyDescription = 'TC de acompanhamento'
    const exam = await f.exam({ patientName, studyDescription })
    const route = `/exams/${exam.id}/prior-exam-requests`
    const request = { requestId: randomUUID(), observation: 'Enviar a TC anterior e o laudo para comparação.' }
    const doctorQueue = async () => responseBody<{ items: Array<{ canRequestPriorExams: boolean }> }>(
      await doctor('get', '/exams').query({ patientName }).set('X-Portal-Kind', 'sourad').expect(200))
    expect((await doctorQueue()).items[0]?.canRequestPriorExams).toBe(false)
    await doctor('post', route).send(request).expect(409)
    const source = responseBody<{ id: string }>(await f.api('post', '/companies').send({ name: 'Hospital de origem da comparação' }).expect(201))
    const unit = responseBody<{ id: string }>(await f.api('post', '/hospital-units', source.id).send({ name: 'Origem da comparação' }).expect(201))
    const otherUnit = responseBody<{ id: string }>(await f.api('post', '/hospital-units', source.id).send({ name: 'Outra unidade de origem' }).expect(201))
    const [intake] = await f.database.query<Array<{ id: string }>>(`INSERT INTO hospital_intakes
      (company_id,unit_id,study_uid,identity_hash,fields,status,exam_id,recipient_company_id,recipient_unit_id,updated_at)
      VALUES($1,$2,$3,$4,$5,'SUBMITTED',$6,$7,$8,'2020-01-01') RETURNING id`,
      [source.id, unit.id, randomUUID(), randomUUID(), { patientName, studyDescription }, exam.id, initialCompanyId, f.unit])
    await f.database.query(`INSERT INTO hospital_intakes(company_id,unit_id,study_uid,identity_hash)
      SELECT $1,$2,'study.'||n,'identity.'||n FROM generate_series(1,200) AS n`, [source.id, unit.id])
    const hospitalQueue = async () => responseBody<Array<{ id: string; status: string; examId: string | null }>>(
      await f.api('get', '/hospital/intakes', source.id).set('X-Portal-Kind', 'hospital').expect(200))
    expect((await hospitalQueue()).map(row => row.id)).not.toContain(intake!.id)
    expect((await doctorQueue()).items[0]?.canRequestPriorExams).toBe(true)
    await hospital('post', route).send(request).expect(403)
    await f.api('post', route).set('X-Unit-Id', f.secondUnit).send(request).expect(404)
    await doctor('post', route).set('X-Portal-Kind', 'hospital').send(request).expect(403)
    await doctor('post', route).set('X-Unit-Id', f.secondUnit).send(request).expect(404)
    await doctor('post', route).send({ ...request, observation: 'x'.repeat(1001) }).expect(400)
    await Promise.all([1, 2].map(() => doctor('post', route).set('X-Portal-Kind', 'sourad').send(request).expect(201)))
    await doctor('post', route).send({ ...request, observation: 'Observação diferente' }).expect(409)
    const queue = await hospitalQueue()
    expect(queue[0]).toMatchObject({ id: intake!.id, examId: exam.id, status: 'SUBMITTED',
      fields: { patientName, studyDescription }, priorExamRequest: { intakeId: intake!.id } })
    expect(JSON.stringify(queue)).not.toContain(request.observation)
    const notes = `/hospital/intakes/${intake!.id}/prior-exam-requests`
    const read = () => f.api('get', notes, source.id).set('X-Portal-Kind', 'hospital')
    await hospital('get', notes).expect(404)
    await read().set('X-Unit-Id', otherUnit.id).expect(404)
    await f.api('get', notes, source.id).set('X-Portal-Kind', 'sourad').expect(403)
    const adminQueue = responseBody<{ items: { canRequestPriorExams: boolean }[] }>(
      await f.api('get', '/exams').query({ patientName }).set('X-Portal-Kind', 'sourad').expect(200))
    expect(adminQueue.items[0]?.canRequestPriorExams).toBe(true)
    await f.api('post', route).set('X-Portal-Kind', 'sourad').send({ requestId: randomUUID() }).expect(201)
    expect((await hospitalQueue())[0]).toMatchObject({ priorExamRequest: { pendingCount: 2 } })
    const observations = responseBody<Array<{ id: string; observation: string; physicianName: string }>>(await read().expect(200))
    expect(observations).toHaveLength(2)
    expect(observations[0]?.observation).toBe('')
    expect(observations[1]).toMatchObject({ id: request.requestId, observation: request.observation, physicianName: 'Médico sintético' })
  })
  it('lets the hospital profile read the observation for its own unit while the doctor is reporting', async () => {
    const examId = await prepared()
    const request = { requestId: randomUUID(), observation: 'Encaminhar o exame comparativo desta paciente.' }
    await doctor('post', `/exams/${examId}/prior-exam-requests`).set('X-Portal-Kind', 'sourad').send(request).expect(201)
    const rows = responseBody<Array<{ id: string; examId: string; status: string; priorExamRequest: { intakeId: string } | null }>>(
      await hospital('get', '/hospital/intakes').set('X-Portal-Kind', 'hospital').expect(200))
    const intake = rows.find(row => row.examId === examId)!
    expect(intake).toMatchObject({ status: 'SUBMITTED', priorExamRequest: { intakeId: intake.id, pendingCount: 1 } })
    const detail = responseBody<{ priorExamRequest: { intakeId: string } }>(
      await hospital('get', `/hospital/intakes/${intake.id}`).expect(200))
    expect(detail.priorExamRequest.intakeId).toBe(intake.id)
    const notes = responseBody<Array<{ observation: string }>>(await hospital('get', `/hospital/intakes/${intake.id}/prior-exam-requests`).expect(200))
    expect(notes.map(item => item.observation)).toEqual([request.observation])
    expect((await f.current(examId)).exam.workflowState).toBe('IN_PROGRESS')
    const filesPath = `/hospital/intakes/${intake.id}/prior-exam-requests/${request.requestId}/files`
    const priorStudyUid = '1.2.826.0.1.3680043.10.800.999'
    const bytes = syntheticDicom({ study: priorStudyUid, series: priorStudyUid + '.1', instance: priorStudyUid + '.1.1' })
    await hospital('post', filesPath).set('X-Unit-Id', f.secondUnit).attach('file', bytes, 'anterior.dcm').expect(404)
    await hospital('post', filesPath.replace(request.requestId, randomUUID())).attach('file', bytes, 'anterior.dcm').expect(404)
    const count = await f.database.query<Array<{ count: string }>>('SELECT count(*) FROM exams')
    const sendFile = () => hospital('post', filesPath).set('X-Portal-Kind','hospital').attach('file', bytes, 'anterior.dcm').expect(201)
    const [one, two] = await Promise.all([sendFile(), sendFile()])
    expect(one.body).toEqual(two.body)
    const object = responseBody<{ id: string }>(one)
    const list = responseBody<Array<{ id: string; priorExamRequestId?: string }>>(await doctor('get', `/exams/${examId}/attachments`).expect(200))
    const sent = list.filter(file => file.priorExamRequestId === request.requestId)
    expect(sent).toHaveLength(1)
    const dicom = await doctor('get', `/exams/${examId}/attachments/${sent[0]!.id}/access`).expect(200)
    expect(dicom.body).toMatchObject({ contentType: 'application/dicom' })
    expect(responseBody<{ downloadName: string }>(dicom).downloadName).toMatch(/^PACIENTE_FLUXO_[A-F0-9_]+\.dcm$/)
    expect(f.storage.signedGetUrl).toHaveBeenLastCalledWith(expect.any(String), 300)
    await doctor('get', `/exams/${object.id}/report`).expect(404)
    expect(await f.database.query('SELECT id FROM dicom_studies WHERE study_uid=$1', [priorStudyUid])).toHaveLength(0)
    expect(await f.database.query('SELECT count(*) FROM exams')).toEqual(count)
    expect((await f.current(examId)).exam.workflowState).toBe('IN_PROGRESS')
    await doctor('put', `/exams/${examId}/report`).send({ clientId, content }).expect(200)
    expect(responseBody<Array<{files:{id:string}[]}>>(await hospital('get', `/hospital/intakes/${intake.id}/prior-exam-requests`).expect(200))[0]?.files)
      .toEqual([expect.objectContaining({ id: object.id, name: 'anterior.dcm' })])
    const pdf = await hospital('post', filesPath).attach('file', await syntheticPdf(), 'laudo anterior.pdf').expect(201)
    const file = responseBody<{ id: string; contentType: string }>(pdf)
    expect(file.contentType).toBe('application/pdf')
    expect(f.storage.put.mock.lastCall?.[1]).toHaveProperty('contentDisposition', expect.stringContaining('inline;'))
    const after = await hospital('get', `/hospital/intakes/${intake.id}`).expect(200)
    expect(after.body).toMatchObject({ priorExamRequest: { pendingCount: 0 }, attachments: [] })
    const queue = responseBody<{ items: Array<{ id: string }> }>(await doctor('get', '/exams')
      .query({ patientName: (await f.current(examId)).exam.patientName }).expect(200))
    expect(queue.items.find(row => row.id === examId)).toMatchObject({ documentCount: 1, priorExamCount: 2 })
    const files = responseBody<Array<{ id: string; name: string; priorExamRequestId: string }>>(
      await doctor('get', `/exams/${examId}/attachments`).expect(200))
    const received = files.find(row => row.name === 'laudo anterior.pdf')!
    expect(received.priorExamRequestId).toBe(request.requestId)
    const access = () => doctor('get', `/exams/${examId}/attachments/${received.id}/access`).expect(200)
    expect((await access()).body).toMatchObject({ contentType: 'application/pdf' })
    expect(f.storage.signedGetUrl).toHaveBeenLastCalledWith(expect.any(String), 300, 'application/pdf')
    await f.database.query("UPDATE stored_objects SET content_type='application/octet-stream' WHERE id=$1", [file.id])
    expect((await access()).body).toMatchObject({ contentType: 'application/pdf' })
    expect(f.storage.readHeader).toHaveBeenCalledWith(expect.any(String), 132)
    await doctor('post', `/exams/${examId}/prior-exam-requests`).send({ requestId: randomUUID() }).expect(201)
    const reopened = responseBody<Array<{ id: string }>>(await hospital('get', '/hospital/intakes').expect(200))
    expect(reopened.find(row => row.id === intake.id)).toMatchObject({ priorExamRequest: { pendingCount: 1 } })
  })
  it('keeps a linked prior exam out of reporting while the current exam can still be reported', async () => {
    const name = 'Histórico comparativo sintético'
    const prior = await f.exam({ patientName: name, performedAt: '2026-10-01T10:00:00Z' })
    const current = await f.exam({ patientName: name, patientId: prior.patientId })
    const link = responseBody<{ id: string }>(await doctor('post', `/exams/${current.id}/comparatives`).send({ comparativeExamId: prior.id }).expect(201))
    const route = `/exams/${prior.id}`
    expect(responseBody<{ isPriorExam: boolean }>(await doctor('get', route + '/workflow-status').expect(200)).isPriorExam).toBe(true)
    const queue = (view: string) => doctor('get','/exams').query({ queue: view, patientName: name }).expect(200)
    expect(responseBody<{items:{id:string}[]}>(await queue('ACTIVE')).items.map(item => item.id)).toEqual([current.id])
    expect(responseBody<{items:{id:string}[]}>(await queue('HISTORY')).items).toEqual([expect.objectContaining({ id: prior.id, isPriorExam: true })])
    await doctor('get', route + '/report').expect(409)
    await doctor('get', route + '/report/completion?view=history').expect(200)
    await doctor('post', route + '/workflow/start').send({ expectedVersion: 1, reason: 'Teste de consulta' }).expect(409)
    await doctor('put', route + '/report/presence/' + clientId).expect(409)
    await doctor('put', route + '/report').send({ clientId, content }).expect(409)
    await f.api('put', route + '/prescription').send({ content }).expect(409)
    await doctor('post', route + '/report/finalize').send({ clientId, signatureId, expectedVersion: 1, contentHash: 'a'.repeat(64) }).expect(409)
    expect(await f.database.query('SELECT exam_id FROM exam_report_drafts WHERE exam_id=$1', [prior.id])).toHaveLength(0)
    await doctor('post', `/exams/${current.id}/workflow/start`).send({ expectedVersion: (await f.current(current.id)).exam.workflowVersion, reason: 'Laudar o exame atual' }).expect(201)
    await f.api('delete', `/exams/${current.id}/comparatives/${link.id}`).expect(200)
    expect(responseBody<{ isPriorExam: boolean }>(await doctor('get', route + '/workflow-status').expect(200)).isPriorExam).toBe(false)
  })
  it('shows the signed historical version and permits finalization only on the current study', async () => {
    const prior = await prepared()
    const signed = responseBody<{ id: string }>(await finalize(prior))
    const earlier = (await f.current(prior)).exam
    const current = await f.exam({ patientId: earlier.patientId, patientName: earlier.patientName, performedAt: '2026-11-01T12:00:00Z' })
    await doctor('post', `/exams/${current.id}/comparatives`).send({ comparativeExamId: prior }).expect(201)
    const version = (await f.current(prior)).exam.workflowVersion
    await doctor('post', `/exams/${prior}/report/revise`).send({ completionId: signed.id, expectedVersion: version, reason: 'Revisão sintética de teste' }).expect(409)
    await f.api('post', `/exams/${prior}/report/send`).send({ completionId: signed.id }).expect(409)
    expect(responseBody<{ id: string }>(await doctor('get', `/exams/${prior}/report/completion?view=history`).expect(200))).toMatchObject({ id: signed.id, content })
    const history = responseBody<{ canRevise: boolean }>(await doctor('get', `/report-versions/${signed.id}/history`).expect(200))
    expect(history.canRevise).toBe(false)
    await doctor('post', `/exams/${current.id}/workflow/start`).send({ expectedVersion: (await f.current(current.id)).exam.workflowVersion, reason: 'Laudar estudo atual' }).expect(201)
    const result = await finalize(current.id)
    expect(result.status).toBe(201)
    expect(responseBody<{ examId: string }>(result).examId).toBe(current.id)
  })
  it('signs and delivers exactly once, including concurrent requests and a legacy resend', async () => {
    const id = await prepared()
    const saved = responseBody<{ contentHash: string }>(await doctor('put', `/exams/${id}/report`).send({ clientId,content }).expect(200))
    const dto = { clientId,signatureId, expectedVersion: (await f.current(id)).exam.workflowVersion, contentHash: saved.contentHash }
    const responses = await Promise.all([doctor('post', `/exams/${id}/report/finalize`).send(dto), doctor('post', `/exams/${id}/report/finalize`).send(dto)])
    expect(responses.map(r => r.status)).toEqual([201, 201])
    const completed = responseBody<{ id: string; sentAt: string | null; physician: { crm: string } }>(responses[0])
    expect(responseBody<{ id: string }>(responses[1]).id).toBe(completed.id)
    expect(completed.sentAt).toBeTruthy()
    expect(responseBody<{ sentAt: string }>(responses[1]).sentAt).toBe(completed.sentAt)
    expect(completed.physician.crm).toBe('87654/SE')
    expect((await f.current(id)).exam.workflowState).toBe('SIGNED')
    await doctor('put', `/exams/${id}/report`).send({ clientId,content }).expect(409)
    await f.act(id, 'reopen', 409)
    await hospital('get', `/exams/${id}/report`).expect(403)
    expect(responseBody<unknown[]>(await hospital('get', '/hospital/results').expect(200)))
      .toContainEqual(expect.objectContaining({ id: completed.id }))
    const received = responseBody<{ content: unknown; sentAt: string }>(await hospital('get', `/hospital/results/${completed.id}`).expect(200))
    expect(received.content).toEqual(content)
    expect(received.sentAt).toBeTruthy()
    await f.api('post', `/exams/${id}/report/send`).send({ completionId: completed.id }).expect(201)
    const events = await f.database.query<Array<{ action: string; count: number }>>(`SELECT action,COUNT(*)::int AS count FROM operational_events WHERE resource_id=$1 AND action IN ('REPORT_FINALIZED','REPORT_DELIVERED') GROUP BY action`, [id])
    expect(events).toEqual(expect.arrayContaining([{ action: 'REPORT_FINALIZED', count: 1 }, { action: 'REPORT_DELIVERED', count: 1 }]))
    await expect(f.database.query('UPDATE exam_report_completions SET snapshot=$2 WHERE id=$1', [completed.id, '{}'])).rejects.toThrow()
  })
  it('preserves the resized report image through reopening, signature and hospital delivery', async () => {
    const id = await prepared()
    const path = `/exams/${id}/report`
    const png = await syntheticSignature()
    const upload = (client: string) => doctor('post', path + '/images')
      .set('X-Report-Client-Id', client)
      .attach('file', png, { filename: 'imagem.png', contentType: 'image/png' })
    await upload(randomUUID()).expect(409)
    const { storageKey, url } = responseBody<{ storageKey: string; url: string }>(await upload(clientId).expect(201))
    expect(storageKey).toMatch(new RegExp('^reports/' + id + '/images/'))
    const attrs = { storageKey, widthPercent: 45, alt: 'Imagem de teste' }
    const withImage = { ...content, content: [...content.content, { type: 'image', attrs: { ...attrs, src: 'expired' } }] }
    const saved = responseBody<{ contentHash: string }>(await doctor('put', path).send({ clientId, content: withImage }).expect(200))
    const hydrated = { ...content, content: [...content.content, { type: 'image', attrs: { ...attrs, src: url } }] }
    expect((await doctor('get', path).expect(200)).body).toMatchObject({ content: hydrated })
    const signed = responseBody<{ id: string }>(await doctor('post', path + '/finalize').send({
      clientId, signatureId, expectedVersion: (await f.current(id)).exam.workflowVersion, contentHash: saved.contentHash,
    }).expect(201))
    const [snapshot] = await f.database.query<Array<{ attrs: unknown }>>(
      "SELECT snapshot->'content'->'content'->1->'attrs' AS attrs FROM exam_report_completions WHERE id=$1", [signed.id],
    )
    expect(snapshot?.attrs).toEqual(attrs)
    expect((await hospital('get', '/hospital/results/' + signed.id).expect(200)).body).toMatchObject({ content: hydrated })
  })
  it('delivers only the doctor’s current attachments and signed prescription with that specific version', async () => {
    const pdf = await syntheticPdf()
    let attachmentId = ''
    const id = await prepared(undefined, async examId => {
      const upload = () => doctor('post', `/exams/${examId}/attachments`).field('category', 'QUESTIONNAIRE')
      const original = responseBody<{ id: string }>(await upload()
        .attach('file', pdf, { filename: 'antigo.pdf', contentType: 'application/pdf' }).expect(201))
      attachmentId = responseBody<{ id: string }>(await upload().field('replacesId', original.id)
        .field('expectedVersion', '1').field('reason', 'Correção do documento')
        .attach('file', pdf, { filename: 'anexo.pdf', contentType: 'application/pdf' }).expect(201)).id
    })
    const prescription = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Prescrição sintética.' }] }] }
    await doctor('put', `/exams/${id}/prescription/sign`).send({ content: prescription, signatureId }).expect(200)
    const preview = await doctor('get', `/exams/${id}/report/signature-preview`).set('X-Portal-Kind', 'sourad').expect(200)
    expect(preview.body).toMatchObject({ originUnitName: expect.any(String) as string,
      documents: { attachmentCount: 1, hasPrescription: true, unsignedPrescription: false } })
    const draft = await doctor('get', `/exams/${id}/report`).expect(200)
    expect(draft.body).toMatchObject({ exam: { originUnitName: responseBody<{ originUnitName: string }>(preview).originUnitName } })
    const completed = responseBody<{ id: string }>(await finalize(id, responseBody<{ deliveryHash: string }>(preview).deliveryHash))
    const result = `/hospital/results/${completed.id}`
    const file = `${result}/attachments/${attachmentId}/access`
    const send = () => doctor('post', `/exams/${id}/report/send`).send({ completionId: completed.id })
    await doctor('get', `/exams/${id}/report/delivery-preview`).expect(409)
    await hospital('get', file).expect(200)
    f.stored.delete(`prescriptions/${id}/prescription.json`)
    await send().expect(201)
    expect(responseBody<unknown[]>(await hospital('get', '/hospital/results').expect(200))).toContainEqual(
      expect.objectContaining({ id: completed.id, hasPrescription: true, attachmentCount: 1 }))
    const received = responseBody<{ attachments: unknown[] }>(await hospital('get', result).expect(200))
    expect(received).toMatchObject({ content, prescription: { content: prescription, signature: { crm: '87654/SE' } } })
    expect(received.attachments).toEqual([{ id: attachmentId, name: 'anexo.pdf', contentType: 'application/pdf',
      category: 'QUESTIONNAIRE', sizeBytes: pdf.length }])
    await hospital('post', `/report-versions/${completed.id}/activity`).set('X-Portal-Kind', 'hospital')
      .send({ activity: 'PRINT_REQUESTED', documentKind: 'PRESCRIPTION' }).expect(201)
    const printEvents = await f.database.query<Array<{ kind: string }>>(`SELECT metadata->>'documentKind' AS kind FROM operational_events
      WHERE action='REPORT_PRINT_REQUESTED' AND resource_id=$1`, [id])
    expect(printEvents).toEqual([{ kind: 'PRESCRIPTION' }])
    const access = responseBody<{ url: string }>(await hospital('get', file).set('X-Portal-Kind', 'hospital').expect(200))
    expect(access.url).toContain('https://storage.example.test/')
    await f.api('get', file).set('X-Unit-Id', f.secondUnit).expect(404)
    await f.api('get', file).set('X-Portal-Kind', 'sourad').expect(403)
    const others = await f.database.query<Array<{ id: string }>>(
      'SELECT id FROM exam_attachments WHERE exam_id=$1 AND id<>$2', [id, attachmentId])
    expect(others).toHaveLength(2)
    for (const other of others) await hospital('get', `${result}/attachments/${other.id}/access`).expect(404)
    f.stored.delete(new URL(access.url).pathname.slice(1))
    await hospital('get', file).expect(409)
    await expect(f.database.query('UPDATE exam_report_delivery_documents SET prescription=NULL WHERE completion_id=$1',
      [completed.id])).rejects.toThrow()
  })
  it('warns the sender about unsigned prescriptions and keeps drafts and administrative uploads private', async () => {
    const id = await prepared()
    await doctor('put', `/exams/${id}/prescription`).send({ content }).expect(200)
    const preview = await doctor('get', `/exams/${id}/report/signature-preview`).expect(200)
    expect(preview.body).toMatchObject({ documents: { attachmentCount: 0, hasPrescription: false, unsignedPrescription: true } })
    const completed = responseBody<{ id: string }>(await finalize(id))
    expect(responseBody<unknown>(await hospital('get', `/hospital/results/${completed.id}`).expect(200)))
      .toMatchObject({ content, prescription: null, attachments: [] })
    await hospital('post', `/report-versions/${completed.id}/activity`)
      .send({ activity: 'PRINT_REQUESTED', documentKind: 'PRESCRIPTION' }).expect(404)
  })
  it('requires a fresh confirmation when the signed prescription or origin changes before signing', async () => {
    const id = await prepared()
    const preview = async () => responseBody<{ deliveryHash: string }>(
      await doctor('get', `/exams/${id}/report/signature-preview`).expect(200))
    const initial = await preview()
    expect(initial.deliveryHash).toMatch(/^[a-f0-9]{64}$/)
    await doctor('put', `/exams/${id}/prescription/sign`).send({ content, signatureId }).expect(200)
    expect((await finalize(id, initial.deliveryHash)).status).toBe(409)
    expect((await finalize(id, null)).status).toBe(409)
    expect((await f.current(id)).exam.workflowState).toBe('IN_PROGRESS')
    expect((await intakeFor(id))?.report).toMatchObject({ resultId: null })
    const confirmed = await preview()
    expect(confirmed.deliveryHash).not.toBe(initial.deliveryHash)
    expect((await finalize(id, confirmed.deliveryHash)).status).toBe(201)
  })
  it('never marks the report as sent if the prescription cannot be verified and allows retry', async () => {
    const id = await prepared()
    const key = `prescriptions/${id}/prescription.json`
    f.stored.set(key, { body: Buffer.from(JSON.stringify({ version: 1, examId: randomUUID(), content })) })
    expect((await finalize(id)).status).toBe(409)
    expect((await f.current(id)).exam.workflowState).toBe('IN_PROGRESS')
    expect(await f.database.query('SELECT id FROM exam_report_completions WHERE exam_id=$1', [id])).toEqual([])
    expect((await intakeFor(id))?.report).toMatchObject({ deliveredAt: null, resultId: null })
    f.stored.delete(key)
    expect((await finalize(id)).status).toBe(201)
  })
  it('allows the sending hospital in a different company to view only its own delivered files', async () => {
    const origin = responseBody<{ id: string }>(await f.api('post', '/companies')
      .send({ name: 'Hospital externo de resultados' }).expect(201))
    const unit = responseBody<{ id: string }>(await f.api('post', '/hospital-units', origin.id)
      .send({ name: 'Unidade externa de resultados' }).expect(201))
    const id = await prepared(unit.id, async examId => {
      await doctor('post', `/exams/${examId}/attachments`).field('category', 'QUESTIONNAIRE')
        .attach('file', await syntheticPdf(), { filename: 'externo.pdf', contentType: 'application/pdf' }).expect(201)
    }, origin.id)
    await doctor('put', `/exams/${id}/prescription/sign`).send({ content, signatureId }).expect(200)
    const { id: completionId } = responseBody<{ id: string }>(await finalize(id))
    expect(await intakeFor(id)).toBeUndefined()
    const route = `/hospital/results/${completionId}`
    const read = (path: string) => f.api('get', path, origin.id).set('X-Unit-Id', unit.id).set('X-Portal-Kind', 'hospital')
    const result = responseBody<{ attachments: Array<{ id: string }> }>(await read(route).expect(200))
    expect(result).toMatchObject({ prescription: { content }, attachments: [{ name: 'externo.pdf' }] })
    const file = `${route}/attachments/${result.attachments[0]!.id}/access`
    await read(file).expect(200)
    await hospital('get', route).expect(404)
    await hospital('get', file).expect(404)
  })
  it('keeps deliveries made before the migration report-only, including on a repeated send', async () => {
    const id = await prepared()
    await doctor('put', `/exams/${id}/prescription/sign`).send({ content, signatureId }).expect(200)
    const { id: completionId } = await legacyCompletion(id)
    await f.database.query('UPDATE exam_report_completions SET sent_at=now(),sent_by_user_id=$2 WHERE id=$1', [completionId, doctorId])
    await doctor('post', `/exams/${id}/report/send`).send({ completionId }).expect(201)
    expect(responseBody<unknown>(await hospital('get', `/hospital/results/${completionId}`).expect(200)))
      .toMatchObject({ content, prescription: null, attachments: [] })
    expect(responseBody<unknown[]>(await hospital('get', '/hospital/results').expect(200)))
      .toContainEqual(expect.objectContaining({ id: completionId, attachmentCount: 0, hasPrescription: false }))
  })
  it('rejects empty or stale documents and returns no completion on failure', async () => {
    const id = await prepared()
    await doctor('put', `/exams/${id}/report`).send({ clientId,content: { type: 'doc', content: [{ type: 'paragraph' }] } }).expect(200)
    const version = (await f.current(id)).exam.workflowVersion
    await doctor('post', `/exams/${id}/report/finalize`).send({ clientId,signatureId, expectedVersion: version, contentHash: '0'.repeat(64) }).expect(409)
    const empty = responseBody<{ contentHash: string }>(await doctor('put', `/exams/${id}/report`).send({ clientId,content: { type: 'doc', content: [] } }).expect(200))
    await doctor('post', `/exams/${id}/report/finalize`).send({ clientId,signatureId, expectedVersion: version, contentHash: empty.contentHash }).expect(400)
    expect((await doctor('get', `/exams/${id}/report/completion`).expect(200)).body).toEqual({ completion: null })
  })
  it('requires explicit signature selection and preserves its image after a subsequent replacement', async () => {
    const id = await prepared()
    const sign = () => doctor('put', `/exams/${id}/prescription/sign`).set('X-Portal-Kind', 'sourad')
    await sign().send({ content }).expect(400)
    await sign().send({ content, signatureId: secondSignatureId }).expect(409)
    await sign().send({ content: { type: 'doc' }, signatureId }).expect(400)
    expect(f.stored.has(`prescriptions/${id}/prescription.json`)).toBe(false)
    const signed = responseBody<{ signature: { image: unknown; signedAt: string } }>(await sign().send({ content, signatureId }).expect(200))
    const saved = responseBody<{ contentHash: string }>(await doctor('put', `/exams/${id}/report`).send({ clientId,content }).expect(200))
    const dto = { clientId,expectedVersion: (await f.current(id)).exam.workflowVersion, contentHash: saved.contentHash }
    await doctor('post', `/exams/${id}/report/finalize`).send(dto).expect(400)
    await doctor('post', `/exams/${id}/report/finalize`).send({ ...dto, signatureId: randomUUID() }).expect(409)
    const finished = responseBody<{ id: string; signature: { id: string; dataUrl: string; sha256: string } }>(await finalize(id).then(response => { expect(response.status).toBe(201); return response }))
    expect(finished.signature.id).toBe(signatureId)
    expect(signed.signature.image).toEqual(finished.signature)
    const replacement = responseBody<{ signature: { id: string; sha256: string } }>(await doctor('post', '/physicians/me/signature').attach('signature', await syntheticSignature(2), { filename: 'new-signature.png', contentType: 'image/png' }).expect(200))
    signatureId = replacement.signature.id
    expect(replacement.signature.sha256).not.toBe(finished.signature.sha256)
    const preserved = responseBody<{ signature: unknown }>(await doctor('get', `/exams/${id}/report/completion`).expect(200))
    expect(preserved.signature).toEqual(finished.signature)
    const prescription = responseBody<{ signature: unknown }>(await doctor('get', `/exams/${id}/prescription`).expect(200))
    expect(prescription.signature).toEqual(signed.signature)
    const print = () => doctor('post', `/exams/${id}/prescription/print`).set('X-Portal-Kind', 'sourad')
    await print().send({ signedAt: signed.signature.signedAt, signatureId: replacement.signature.id }).expect(409)
    await print().send({ signedAt: signed.signature.signedAt, signatureId: finished.signature.id }).expect(201)
    const events = await f.database.query<Array<{ id: string }>>(
      "SELECT metadata->>'signatureId' AS id FROM operational_events WHERE resource_id=$1 AND action='PRESCRIPTION_PRINT_REQUESTED'", [id])
    expect(events).toEqual([{ id: finished.signature.id }])
    const result = responseBody<{ signature: unknown; prescription: { signature: unknown } }>(
      await hospital('get', `/hospital/results/${finished.id}`).expect(200))
    expect(result.signature).toEqual(finished.signature)
    expect(result.prescription.signature).toEqual(signed.signature)
  })
  it('preserves origin hospital isolation for list and direct document access', async () => {
    const id = await prepared(f.secondUnit)
    const response = await finalize(id)
    expect(response.status).toBe(201)
    const completed = responseBody<{ id: string }>(response)
    await hospital('get', `/hospital/results/${completed.id}`).expect(404)
    await hospital('get', `/report-versions/${completed.id}/history`).expect(404)
    await hospital('post', `/report-versions/${completed.id}/review`).send({reason:'Tentativa em laudo de outro hospital'}).expect(404)
    await hospital('post', `/report-versions/${completed.id}/activity`).send({activity:'EXPORT_REQUESTED'}).expect(404)
    const list = responseBody<Array<{ id: string }>>(await hospital('get', '/hospital/results').expect(200))
    expect(list.some(item => item.id === completed.id)).toBe(false)
  })
  it.each(['REPORT_FINALIZED', 'REPORT_DELIVERED'])('rolls back the signature and delivery when auditing %s fails', async action => {
    const id = await prepared()
    const audit=f.app.get(OperationalAuditService),record=audit.record.bind(audit)
    const failure = jest.spyOn(audit,'record').mockImplementation((context,event,manager)=>event.action===action?Promise.reject(new Error('SYNTHETIC_AUDIT_FAILURE')):record(context,event,manager))
    try { expect((await finalize(id)).status).toBe(500) } finally { failure.mockRestore() }
    expect((await f.current(id)).exam.workflowState).toBe('IN_PROGRESS')
    expect((await doctor('get', `/exams/${id}/report/completion`).expect(200)).body).toEqual({ completion: null })
    expect(await f.database.query("SELECT id FROM operational_events WHERE resource_id=$1 AND action IN ('REPORT_FINALIZED','REPORT_DELIVERED')", [id])).toEqual([])
  })
  it('blocks completion while complementary files await hospital review', async () => {
    const id = await prepared()
    await f.database.query("UPDATE hospital_intakes SET status='DRAFT' WHERE exam_id=$1", [id])
    expect((await finalize(id)).status).toBe(409)
  })
  it('does not deliver a finalized report after the evidence changes', async () => {
    const id = await prepared()
    const completed = await legacyCompletion(id)
    await f.database.query('UPDATE exams SET evidence_version=evidence_version+1 WHERE id=$1', [id])
    await f.api('post', `/exams/${id}/report/send`).send({ completionId: completed.id }).expect(409)
    await hospital('get', `/hospital/results/${completed.id}`).expect(404)
  })
  it('starts, finalizes and returns an unclassified exam without preparation or checklist confirmation', async () => {
    const id = (await f.exam({ examTypeId: undefined, studyDescription: 'Exame sem classificação ' + randomUUID() })).id
    const before = await f.current(id)
    expect(before.checklist.satisfied).toBe(false)
    expect(before.exam.preparedAt).toBeNull()
    expect(before.exam.normalizationStatus).not.toBe('APPROVED')
    await f.database.query(`INSERT INTO hospital_intakes(company_id,unit_id,study_uid,identity_hash,status,exam_id,recipient_company_id,recipient_unit_id)
      VALUES($1,$2,$3,$4,'SUBMITTED',$5,$1,$2)`, [initialCompanyId, f.unit, 'qa.' + randomUUID(), randomUUID(), id])
    await doctor('post', `/exams/${id}/workflow/start`).send({ expectedVersion: before.exam.workflowVersion, reason: 'Elaboração direta sem preparação' }).expect(201)
    const current = await f.current(id)
    expect(current.exam.workflowState).toBe('IN_PROGRESS')
    expect(current.exam.preparedAt).toBeNull()
    expect(current.checklist.satisfied).toBe(false)
    const response = await finalize(id)
    expect(response.status).toBe(201)
    const completed = responseBody<{ id: string }>(response)
    await hospital('get', `/hospital/results/${completed.id}`).expect(200)
  })
  it('allows direct reporting when the hospital has no preparation policy configured', async () => {
    const id = (await f.exam({ unitId: f.secondUnit })).id
    const before = await f.current(id)
    expect(before.checklist.satisfied).toBe(false)
    await doctor('post', `/exams/${id}/workflow/start`).send({ expectedVersion: before.exam.workflowVersion, reason: 'Elaboração sem regra de preparação' }).expect(201)
    expect((await finalize(id)).status).toBe(201)
  })
  it('keeps pending hospital reception blocked even when preparation is optional', async () => {
    const id = (await f.exam()).id
    await f.database.query(`INSERT INTO hospital_intakes(company_id,unit_id,study_uid,identity_hash,status,exam_id,recipient_company_id,recipient_unit_id)
      VALUES($1,$2,$3,$4,'DRAFT',$5,$1,$2)`, [initialCompanyId, f.unit, 'qa.' + randomUUID(), randomUUID(), id])
    await doctor('post', `/exams/${id}/workflow/start`).send({ expectedVersion: (await f.current(id)).exam.workflowVersion, reason: 'Tentativa durante recebimento' }).expect(409)
  })
  const queueIds = async (api: typeof doctor, assignment: 'MINE' | 'UNASSIGNED') =>
    responseBody<{ items: Array<{ id: string }> }>(await api('get', `/exams?assignment=${assignment}&pageSize=50`).expect(200)).items.map(item => item.id)

  it('claims the exam and the editor together on open, and resumes the same doctor’s draft', async () => {
    const id = (await f.exam()).id
    const path = `/exams/${id}`
    const open = async (editor: string) => {
      const expectedVersion = (await f.current(id)).exam.workflowVersion
      await doctor('post', path + '/workflow/start')
        .send({ expectedVersion, reason: 'Abertura do laudário', clientId: editor }).expect(201)
      expect((await doctor('get', path + '/workflow-status').expect(200)).body).toMatchObject({
        workflowState: 'IN_PROGRESS', reportingUserId: doctorId, editingUserId: doctorId,
        workflowVersion: expectedVersion + 1,
      })
    }
    await open(clientId)
    expect(await queueIds(doctor, 'MINE')).toContain(id)
    expect(await queueIds(secondDoctor, 'UNASSIGNED')).not.toContain(id)
    await doctor('put', path + '/report/presence/' + clientId).expect(200)
    await doctor('put', path + '/report/presence/' + randomUUID()).expect(409)
    await doctor('post', path + '/report/session/close').send({ clientId, content }).expect(201)
    const typed = (await f.current(id)).exam
    expect(typed.workflowState).toBe('TYPED')
    await secondDoctor('post', path + '/workflow/start').send({
      expectedVersion: typed.workflowVersion, reason: 'Abertura do laudário', clientId: randomUUID(),
    }).expect(400)
    const next = randomUUID()
    await open(next)
    expect((await doctor('get', path + '/report').expect(200)).body).toMatchObject({ content })
    await doctor('post', path + '/report/session/close').send({ clientId: next, content }).expect(201)
  })

  it('releases an empty exam if the doctor leaves before the first heartbeat', async () => {
    const id = (await f.exam()).id
    const path = `/exams/${id}`
    await doctor('post', path + '/workflow/start')
      .send({ expectedVersion: 1, reason: 'Abertura do laudário', clientId }).expect(201)
    await doctor('post', path + '/report/session/close').send({ clientId }).expect(201)
    expect((await f.current(id)).exam).toMatchObject({
      reportingUserId: null, reportingStartedAt: null, workflowState: 'TO_PREPARE',
    })
    expect(await f.app.get(ReportSessionStore).current(id)).toBeNull()
    expect(await queueIds(secondDoctor, 'UNASSIGNED')).toContain(id)
  })

  it('guards automatic opening and rolls the assignment back if the session cannot be acquired', async () => {
    const id = (await f.exam()).id
    const path = `/exams/${id}/workflow/start`
    const dto = { expectedVersion: 1, reason: 'Abertura do laudário', clientId }
    await f.api('post', path).send(dto).expect(403)
    await doctor('post', path).send({ ...dto, clientId: 'invalid' }).expect(400)
    const sessions = f.app.get(ReportSessionStore)
    const acquire = jest.spyOn(sessions, 'acquire').mockRejectedValueOnce(new Error('SYNTHETIC_SESSION_FAILURE'))
    try { await doctor('post', path).send(dto).expect(500) } finally { acquire.mockRestore() }
    expect((await f.current(id)).exam).toMatchObject({ reportingUserId: null, workflowState: 'TO_PREPARE', workflowVersion: 1 })
    expect(await sessions.current(id)).toBeNull()
    const responses = await Promise.all([
      doctor('post', path).send(dto),
      secondDoctor('post', path).send({ ...dto, clientId: randomUUID() }),
    ])
    expect(responses.map(response => response.status).sort()).toEqual([201, 409])
    expect((await sessions.current(id))?.user_id).toBe((await f.current(id)).exam.reportingUserId)
  })

  it('moves an exam to the responsible doctor queue and retains it without an open editor', async () => {
    const id = (await f.exam()).id
    expect(await queueIds(doctor, 'UNASSIGNED')).toContain(id)
    await doctor('post', `/exams/${id}/workflow/start`).send({ expectedVersion: 1, reason: 'Assumindo na fila pessoal' }).expect(201)
    expect(await queueIds(doctor, 'UNASSIGNED')).not.toContain(id)
    expect(await queueIds(doctor, 'MINE')).toContain(id)
    expect(await queueIds(secondDoctor, 'MINE')).not.toContain(id)
    expect((await f.current(id)).exam.reportingUserId).toBe(doctorId)
    expect((await f.database.query<Array<{ count: string }>>('SELECT count(*) FROM exam_report_presences WHERE exam_id=$1', [id]))[0]!.count).toBe('0')
    await secondDoctor('put', `/exams/${id}/report`).send({ clientId,content }).expect(403)
    await secondDoctor('post', `/exams/${id}/report/finalize`).send({ clientId,signatureId, expectedVersion: 2, contentHash: 'a'.repeat(64) }).expect(403)
    await f.api('get', '/exams?assignment=MINE').expect(403)
    await f.act(id, 'reopen')
    expect(await queueIds(doctor, 'MINE')).not.toContain(id)
    expect(await queueIds(secondDoctor, 'UNASSIGNED')).toContain(id)
  })

  it('allows only one doctor to acquire the exam concurrently and rolls assignment back on audit failure', async () => {
    const id = (await f.exam()).id
    const dto = { expectedVersion: 1, reason: 'Aquisição concorrente na fila' }
    const responses = await Promise.all([doctor('post', `/exams/${id}/workflow/start`).send(dto), secondDoctor('post', `/exams/${id}/workflow/start`).send(dto)])
    expect(responses.map(response => response.status).sort()).toEqual([201, 409])
    const owner = responses[0].status === 201 ? doctor : secondDoctor
    const other = responses[0].status === 201 ? secondDoctor : doctor
    expect(await queueIds(owner, 'MINE')).toContain(id)
    expect(await queueIds(other, 'MINE')).not.toContain(id)
    await f.act(id, 'cancel')
    expect(await queueIds(owner, 'MINE')).not.toContain(id)

    const failedId = (await f.exam()).id
    const failure = jest.spyOn(f.app.get(OperationalAuditService), 'record').mockRejectedValueOnce(new Error('SYNTHETIC_ASSIGNMENT_AUDIT_FAILURE'))
    try { await doctor('post', `/exams/${failedId}/workflow/start`).send(dto).expect(500) } finally { failure.mockRestore() }
    expect((await f.current(failedId)).exam.reportingUserId).toBeNull()
    expect(await queueIds(doctor, 'UNASSIGNED')).toContain(failedId)
  })

  it('shows the assigned physician and the current status to the sending hospital, never draft content', async () => {
    const id = await prepared()
    const intake = await intakeFor(id)
    expect(intake?.report).toMatchObject({ workflowState: 'IN_PROGRESS', physicianName: 'Médico sintético',
      startedAt: expect.any(String) as string, deliveredAt: null, resultId: null })
    expect(intake?.report).not.toHaveProperty('content')
    await f.api('get', '/hospital/intakes/' + intake!.id).set('X-Unit-Id', f.secondUnit).expect(404)
    const completed = responseBody<{ id: string }>(await finalize(id))
    const delivered = { workflowState: 'SIGNED', resultId: completed.id, deliveredAt: expect.any(String) as string, version: 1 }
    expect((await intakeFor(id))?.report).toMatchObject(delivered)
    expect((await hospital('get', '/hospital/intakes/' + intake!.id).expect(200)).body).toMatchObject({ report: delivered })
    await hospital('post', '/report-versions/' + completed.id + '/review').send({ reason: 'Nova conferência do estudo' }).expect(201)
    expect((await intakeFor(id))?.report).toMatchObject({ workflowState: 'REVIEW', resultId: completed.id })
    expect(responseBody<unknown[]>(await hospital('get', '/hospital/results').expect(200))).toContainEqual(
      expect.objectContaining({ id: completed.id, workflowState: 'REVIEW' }))
  })
  it('moves the signed exam into the authenticated doctor history and restricts access by unit', async () => {
    const id = await prepared()
    const patient = (await f.current(id)).exam.patientName
    expect(await queueIds(doctor, 'MINE')).toContain(id)
    expect((await myReports(doctor, patient)).total).toBe(0)
    const completed = responseBody<{ id: string }>(await finalize(id))
    expect(await queueIds(doctor, 'MINE')).not.toContain(id)
    expect((await f.current(id)).exam.reportingUserId).toBe(doctorId)
    const reports = await myReports(doctor, patient.toLowerCase())
    expect(reports.total).toBe(1)
    expect(reports.items[0]).toMatchObject({ examId: id, id: completed.id, version: 1, sentAt: expect.any(String) as string })
    expect(reports.items[0]).not.toHaveProperty('content')
    expect((await myReports(secondDoctor, patient)).total).toBe(0)
    expect((await doctor('get', '/reports/mine').set('X-Unit-Id', f.secondUnit).query({ search: patient }).expect(200)).body).toMatchObject({ total: 0 })
    await doctor('get', '/reports/mine').set('X-Portal-Kind', 'hospital').expect(403)
    await doctor('get', '/reports/mine?pageSize=500').expect(400)
    await f.api('get', '/reports/mine').expect(403)
    await hospital('get', '/reports/mine').expect(403)
  })
  it('keeps a signature without a sending hospital in history without claiming a delivery', async () => {
    const { id } = await f.exam()
    await doctor('post', `/exams/${id}/workflow/start`).send({ expectedVersion: 1, reason: 'Início pelo médico responsável' }).expect(201)
    await doctor('get', `/exams/${id}/report/signature-preview`).expect(200, { originUnitName: null, documents: null, deliveryHash: null })
    const draft = await doctor('get', `/exams/${id}/report`).expect(200)
    expect(draft.body).toMatchObject({ exam: { originUnitName: null } })
    const completed = await finalize(id, null)
    expect(completed.status).toBe(201)
    expect(completed.body).toMatchObject({ sentAt: null, originUnitName: null })
    expect(await queueIds(doctor, 'MINE')).not.toContain(id)
    expect((await myReports(doctor)).items[0]).toMatchObject({ examId: id, sentAt: null })
  })
  const revisionDto=async(id:string,completionId:string,reason='Correção justificada de informação do laudo')=>({completionId,expectedVersion:(await f.current(id)).exam.workflowVersion,reason})
  const corrected={type:'doc',content:[{type:'paragraph',content:[{type:'text',text:'Texto sintético corrigido e conferido pelo médico.'}]}]}

  it('saves before forced exit, preserves Digitado, requires a takeover reason and fences out old clients',async()=>{
    const id=await prepared()
    await doctor('put',`/exams/${id}/report`).send({clientId,content}).expect(200)
    await doctor('put',`/exams/${id}/report/presence/${randomUUID()}`).expect(409)
    await secondDoctor('get',`/exams/${id}/report`).expect(409)
    await f.api('post',`/exams/${id}/report/session/force-release`).send({reason:'Transferência solicitada pela administração'}).expect(201)
    expect(responseBody<{releaseRequested:boolean}>(await doctor('put',`/exams/${id}/report/presence/${clientId}`).expect(200)).releaseRequested).toBe(true)
    await doctor('post',`/exams/${id}/report/session/close`).send({clientId,content:corrected}).expect(201)
    expect((await f.current(id)).exam.workflowState).toBe('TYPED')
    expect(responseBody<{content:unknown}>(await doctor('get',`/exams/${id}/report`).expect(200)).content).toEqual(corrected)
    await f.database.query('SELECT invalidate_exam_preparation($1,$2,$3)',[id,'Nova evidência preserva o laudo Digitado',doctorId])
    expect((await f.current(id)).exam.workflowState).toBe('TYPED')
    await secondDoctor('get',`/exams/${id}/report`).expect(409)
    await doctor('put',`/exams/${id}/report`).send({clientId,content}).expect(409)
    const version=(await f.current(id)).exam.workflowVersion
    await secondDoctor('post',`/exams/${id}/workflow/start`).send({expectedVersion:version,reason:'Continuidade do laudo'}).expect(400)
    await secondDoctor('post',`/exams/${id}/workflow/start`).send({expectedVersion:version,reason:'Continuidade do laudo',takeoverReason:'Continuidade autorizada após troca de plantão'}).expect(201)
    const otherClient=randomUUID()
    await secondDoctor('put',`/exams/${id}/report/presence/${otherClient}`).expect(200)
    await doctor('put',`/exams/${id}/report`).send({clientId,content}).expect(403)
    await secondDoctor('put',`/exams/${id}/report`).send({clientId:otherClient,content:corrected}).expect(200)
    await secondDoctor('post',`/exams/${id}/report/session/close`).send({clientId:otherClient}).expect(201)
  })

  it('rolls back both draft changes and session release if auditing fails; expired sessions cannot save',async()=>{
    const id=await prepared()
    await doctor('put',`/exams/${id}/report`).send({clientId,content}).expect(200)
    const failure=jest.spyOn(f.app.get(OperationalAuditService),'record').mockRejectedValueOnce(new Error('SYNTHETIC_CLOSE_AUDIT_FAILURE'))
    try{await doctor('post',`/exams/${id}/report/session/close`).send({clientId,content:corrected}).expect(500)}finally{failure.mockRestore()}
    expect((await f.current(id)).exam.workflowState).toBe('IN_PROGRESS')
    expect(responseBody<{content:unknown}>(await doctor('get',`/exams/${id}/report`).expect(200)).content).toEqual(content)
    await f.database.query("UPDATE exam_report_sessions SET expires_at=now()-interval '1 second' WHERE exam_id=$1",[id])
    await f.app.get(ReportSessionStore).expire()
    expect((await f.current(id)).exam.workflowState).toBe('TYPED')
    await doctor('put',`/exams/${id}/report`).send({clientId,content:corrected}).expect(409)
  })

  it('requires reasons and medical authority for revision, preserves signed versions and delivers only the latest',async()=>{
    const id=await prepared()
    const first=responseBody<{id:string;version:number;signature:unknown}>(await finalize(id))
    const [original]=await f.database.query<Array<{snapshot:unknown}>>('SELECT snapshot FROM exam_report_completions WHERE id=$1',[first.id])
    await doctor('post',`/report-versions/${first.id}/review`).send({reason:'Rever descrição solicitada pelo hospital'}).expect(403)
    await hospital('post',`/report-versions/${first.id}/review`).send({reason:'Rever descrição solicitada pelo hospital'}).expect(201)
    expect((await f.current(id)).exam.workflowState).toBe('REVIEW')
    await secondDoctor('post',`/exams/${id}/report/revise`).send(await revisionDto(id,first.id)).expect(403)
    await doctor('post',`/exams/${id}/report/revise`).send(await revisionDto(id,first.id,'          ')).expect(400)
    const [second]=await f.database.query<Array<{user_id:string}>>('SELECT user_id FROM physicians WHERE crm=$1',['87655/SE'])
    await f.api('post',`/exams/${id}/report/authorize`).send({completionId:first.id,physicianUserId:second!.user_id,reason:'Gerência autoriza médico substituto para esta versão'}).expect(201)
    // The original signer makes version 2; the grant for version 1 must not authorize version 2.
    await doctor('post',`/exams/${id}/report/revise`).send(await revisionDto(id,first.id)).expect(201)
    const image = responseBody<{ storageKey: string }>(await doctor('post', `/exams/${id}/prescription/images`)
      .attach('file', await syntheticSignature(), { filename: 'prescricao.png', contentType: 'image/png' }).expect(201))
    const imageDoc = { type: 'doc', content: [{ type: 'image', attrs: { storageKey: image.storageKey, src: 'expired' } }] }
    await doctor('put', `/exams/${id}/prescription/sign`).send({ content: imageDoc, signatureId }).expect(200)
    await doctor('put',`/exams/${id}/report/presence/${clientId}`).expect(200)
    const saved=responseBody<{contentHash:string}>(await doctor('put',`/exams/${id}/report`).send({clientId,content:corrected}).expect(200))
    const secondVersion=responseBody<{id:string;version:number}>(await doctor('post',`/exams/${id}/report/finalize`).send({clientId,signatureId,expectedVersion:(await f.current(id)).exam.workflowVersion,contentHash:saved.contentHash}).expect(201))
    expect(secondVersion.version).toBe(2)
    expect((await f.current(id)).exam.workflowState).toBe('RESIGNED')
    await secondDoctor('post',`/exams/${id}/report/revise`).send(await revisionDto(id,secondVersion.id)).expect(403)
    expect((await f.database.query<Array<{snapshot:unknown}>>('SELECT snapshot FROM exam_report_completions WHERE id=$1',[first.id]))[0]!.snapshot).toEqual(original!.snapshot)
    await expect(f.database.query('DELETE FROM exam_report_completions WHERE id=$1',[first.id])).rejects.toThrow()
    await expect(f.database.query("UPDATE exam_report_completions SET snapshot='{}' WHERE id=$1",[first.id])).rejects.toThrow()
    const before=responseBody<Array<{examId:string;id:string}>>(await hospital('get','/hospital/results').expect(200))
    expect(before.find(row=>row.examId===id)?.id).toBe(secondVersion.id)
    const mine = (await myReports(doctor)).items.filter(item => item.examId === id)
    expect(mine).toHaveLength(1)
    expect(mine[0]?.id).toBe(secondVersion.id)
    await f.api('post',`/exams/${id}/report/send`).send({completionId:first.id}).expect(409)
    expect(responseBody<unknown>(await hospital('get', `/hospital/results/${first.id}`).expect(200)))
      .toMatchObject({ prescription: null })
    expect(responseBody<unknown>(await hospital('get', `/hospital/results/${secondVersion.id}`).expect(200)))
      .toMatchObject({ prescription: { content: { content: [{ attrs: { src: 'https://storage.example.test/' + image.storageKey } }] } } })
    const [copy] = await f.database.query<Array<{ attrs: unknown }>>(`SELECT prescription #> '{content,content,0,attrs}'
      AS attrs FROM exam_report_delivery_documents WHERE completion_id=$1`, [secondVersion.id])
    expect(copy?.attrs).toEqual({ storageKey: image.storageKey })
    expect(responseBody<Array<{examId:string;id:string}>>(await hospital('get','/hospital/results').expect(200)).find(row=>row.examId===id)?.id).toBe(secondVersion.id)
    const historical=responseBody<{signature:unknown}>(await hospital('get',`/report-versions/${first.id}`).expect(200))
    expect(historical.signature).toEqual(first.signature)
    await hospital('post',`/report-versions/${first.id}/activity`).send({activity:'PRINT_REQUESTED'}).expect(201)
    await hospital('post',`/report-versions/${secondVersion.id}/activity`).send({activity:'EXPORT_REQUESTED'}).expect(201)
    const events=await f.database.query<Array<{action:string}>>("SELECT action FROM operational_events WHERE resource_id=$1 AND action IN ('REPORT_PRINT_REQUESTED','REPORT_EXPORT_REQUESTED')",[id])
    expect(events.map(e=>e.action)).toEqual(expect.arrayContaining(['REPORT_PRINT_REQUESTED','REPORT_EXPORT_REQUESTED']))
  },30000)

  it('allows the manager-approved substitute to sign with their own image and revalidates without changing the signed version',async()=>{
    const id=await prepared(),first=responseBody<{id:string}>(await finalize(id))
    const [second]=await f.database.query<Array<{user_id:string}>>('SELECT user_id FROM physicians WHERE crm=$1',['87655/SE'])
    await f.api('post',`/exams/${id}/report/authorize`).send({completionId:first.id,physicianUserId:second!.user_id,reason:'Médico substituto autorizado pela gerência'}).expect(201)
    await secondDoctor('post',`/exams/${id}/report/revise`).send(await revisionDto(id,first.id)).expect(201)
    const client=randomUUID()
    await secondDoctor('put',`/exams/${id}/report/presence/${client}`).expect(200)
    const saved=responseBody<{contentHash:string}>(await secondDoctor('put',`/exams/${id}/report`).send({clientId:client,content:corrected}).expect(200))
    const revised=responseBody<{id:string;version:number;physician:{crm:string};signature:{id:string}}>(await secondDoctor('post',`/exams/${id}/report/finalize`).send({clientId:client,signatureId:secondSignatureId,expectedVersion:(await f.current(id)).exam.workflowVersion,contentHash:saved.contentHash}).expect(201))
    expect(revised.version).toBe(2);expect(revised.signature.id).toBe(secondSignatureId);expect(revised.physician.crm).toBe('87655/SE')
    expect((await myReports(doctor)).items.find(item => item.examId === id)?.id).toBe(first.id)
    expect((await myReports(secondDoctor)).items.find(item => item.examId === id)?.id).toBe(revised.id)
    expect((await intakeFor(id))?.report).toMatchObject({ workflowState: 'RESIGNED', physicianName: 'Segundo médico sintético', resultId: revised.id })
    await hospital('post',`/report-versions/${revised.id}/review`).send({reason:'Solicitação de nova conferência sem alteração'}).expect(201)
    const [before]=await f.database.query<Array<{snapshot:unknown;content_hash:string}>>('SELECT snapshot,content_hash FROM exam_report_completions WHERE id=$1',[revised.id])
    await secondDoctor('post',`/exams/${id}/report/revalidate`).send(await revisionDto(id,revised.id,'Revisto pelo médico e mantido integralmente sem alteração')).expect(201)
    expect((await f.current(id)).exam.workflowState).toBe('REVALIDATED')
    expect(await f.database.query('SELECT snapshot,content_hash FROM exam_report_completions WHERE id=$1',[revised.id])).toEqual([before])
    expect((await f.database.query<Array<{count:string}>>('SELECT count(*) FROM exam_report_completions WHERE exam_id=$1',[id]))[0]!.count).toBe('2')
  },30000)
  it('allows a physician with the senior permission to start a justified correction of another physician report',async()=>{
    const id=await prepared(),first=responseBody<{id:string}>(await finalize(id))
    const [second]=await f.database.query<Array<{user_id:string}>>('SELECT user_id FROM physicians WHERE crm=$1',['87655/SE'])
    const [membership]=await f.database.query<Array<{id:string;access_role_id:string}>>('SELECT id,access_role_id FROM company_memberships WHERE user_id=$1 AND company_id=$2',[second!.user_id,initialCompanyId])
    const [senior]=await f.database.query<Array<{id:string}>>("SELECT id FROM access_roles WHERE company_id=$1 AND code='SENIOR_DOCTOR'",[initialCompanyId])
    await f.database.query('UPDATE company_memberships SET access_role_id=$2 WHERE id=$1',[membership!.id,senior!.id])
    try{await secondDoctor('post',`/exams/${id}/report/revise`).send(await revisionDto(id,first.id,'Revisão justificada pelo médico sênior')).expect(201)}
    finally{await f.database.query('UPDATE company_memberships SET access_role_id=$2 WHERE id=$1',[membership!.id,membership!.access_role_id])}
  })
})
