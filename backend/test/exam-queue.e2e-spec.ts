import { randomUUID } from 'node:crypto'
import { getStorageToken } from '@nestjs/throttler'
import { authenticatedTestRequest } from './authenticated-test-request'
import { responseBody } from './operational-documents.fixture'
import { syntheticSignature } from './synthetic-signature'
import { createWorkflowFixture } from './workflow.fixture'

type Page = {
  items: Array<{ id: string; workflowState: string; reportingUserId: string | null }>
  counts: Array<{ userId: string | null; total: number }>
  total: number
}

describe('Management exam assignment and personal queues', () => {
  let f: Awaited<ReturnType<typeof createWorkflowFixture>>
  const management = (path: string) => f.api('get', path).set('X-Portal-Kind', 'configuracoes')
  const assign = (id: string, physicianUserId: string, expectedVersion = 1) =>
    f.api('post', `/exam-queue/${id}/assign`).set('X-Portal-Kind', 'configuracoes').send({ physicianUserId, expectedVersion })
  const doctor = async (number: string, unitId: string) => {
    const crm = number + '/SE'
    const { initialPassword } = responseBody<{ initialPassword: string }>(await f.api('post', '/physicians')
      .send({ email: number + '@integration.test', name: 'Médico sintético ' + number, crm, allUnits: false, unitIds: [unitId] }).expect(201))
    const api = await authenticatedTestRequest(f.server, crm, initialPassword)
    await api('put', '/auth/password').send({ currentPassword: initialPassword, newPassword: 'Senha sintética de laudos 2026!' }).expect(200)
    await api('post', '/physicians/me/signature').attach('signature', await syntheticSignature(),
      { filename: 'signature.png', contentType: 'image/png' }).expect(200)
    const [record] = await f.database.query<Array<{ id: string }>>('SELECT user_id AS id FROM physicians WHERE crm=$1', [crm])
    return { api, id: record!.id }
  }
  let first: Awaited<ReturnType<typeof doctor>>, second: typeof first, outside: typeof first
  beforeAll(async () => {
    f = await createWorkflowFixture()
    first = await doctor('88101', f.unit)
    second = await doctor('88102', f.unit)
    outside = await doctor('88103', f.secondUnit)
  }, 60000)
  afterAll(async () => { await f?.app.close() })
  beforeEach(() => {
    const storage = f.app.get<{ onApplicationShutdown: () => void; storage: Map<string, unknown> }>(getStorageToken())
    storage.onApplicationShutdown()
    storage.storage.clear()
  })

  it('moves the exam once, keeps the real status, and counts only the owner’s open work', async () => {
    const { id } = await f.exam()
    const available = async () => responseBody<Page>(await management('/exam-queue').expect(200))
    const assigned = async () => responseBody<Page>(await management('/exam-queue')
      .query({ scope: 'ASSIGNED', physicianUserId: first.id }).expect(200))
    const mine = async () => responseBody<Page>(await first.api('get', '/exams?assignment=MINE').expect(200))
    const badge = async () => responseBody<{ total: number }>(await first.api('get', '/exam-queue/mine/count')
      .set('X-Portal-Kind', 'sourad').expect(200)).total
    expect((await available()).items.map(e => e.id)).toContain(id)
    expect(await badge()).toBe(0)
    await assign(id, first.id).expect(201)
    expect((await available()).items.map(e => e.id)).not.toContain(id)
    expect((await assigned()).items[0]).toMatchObject({ id, reportingUserId: first.id, workflowState: 'TO_PREPARE' })
    expect((await assigned()).counts).toContainEqual(expect.objectContaining({ userId: first.id, total: 1 }))
    expect((await mine()).items[0]?.id).toBe(id)
    expect(await badge()).toBe(1)
    expect(responseBody<{ total: number }>(await second.api('get', '/exam-queue/mine/count').expect(200)).total).toBe(0)
    await assign(id, second.id, 2).expect(409)
    const start = (clientId: string, expectedVersion: number) => ({ expectedVersion, reason: 'Abertura de teste', clientId })
    await second.api('post', `/exams/${id}/workflow/start`).send(start(randomUUID(), 2)).expect(403)
    const clientId = randomUUID()
    await first.api('post', `/exams/${id}/workflow/start`).send(start(clientId, 2)).expect(201)
    expect((await assigned()).items[0]?.workflowState).toBe('IN_PROGRESS')
    await first.api('post', `/exams/${id}/report/session/close`).send({ clientId }).expect(201)
    expect((await mine()).items[0]?.reportingUserId).toBe(first.id)
    await first.api('post', `/exams/${id}/workflow/start`).send(start(clientId, 4)).expect(201)
    const content = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Exemplo de rascunho.' }] }] }
    await first.api('post', `/exams/${id}/report/session/close`).send({ clientId, content }).expect(201)
    expect((await assigned()).items[0]?.workflowState).toBe('TYPED')
    const general = responseBody<Page>(await second.api('get', '/exams?assignment=UNASSIGNED').expect(200))
    expect(general.items.map(e => e.id)).not.toContain(id)
    await second.api('post', `/exams/${id}/workflow/start`).send({ ...start(randomUUID(), 6), takeoverReason: 'Tentativa de assumir outro exame' }).expect(403)
    await f.act(id, 'cancel')
    expect(await badge()).toBe(0)
    expect((await assigned()).total).toBe(0)
  }, 30000)

  it('rejects concurrent assignment and records only the successful one', async () => {
    const { id } = await f.exam()
    const results = await Promise.all([assign(id, first.id), assign(id, second.id)])
    expect(results.map(result => result.status).sort()).toEqual([201, 409])
    const events = await f.database.query<Array<{ physician: string }>>(
      "SELECT metadata->>'physicianUserId' AS physician FROM operational_events WHERE resource_id=$1 AND action='EXAM_ASSIGNED'", [id])
    expect(events).toEqual([{ physician: (await f.current(id)).exam.reportingUserId }])
  })

  it('scopes doctors, exams and read-only clinical resources to the authorized portal and units', async () => {
    const { id } = await f.exam()
    const doctors = responseBody<Array<{ userId: string }>>(await management('/exam-queue/physicians').set('X-Unit-Id', f.unit).expect(200))
    expect(doctors.map(d => d.userId)).toContain(first.id)
    expect(doctors.map(d => d.userId)).not.toContain(outside.id)
    await assign(id, outside.id).expect(404)
    await assign(id, first.id).set('X-Unit-Id', f.secondUnit).expect(404)
    await assign(id, first.id).set('X-Portal-Kind', 'sourad').expect(403)
    await first.api('get', '/exam-queue').expect(403)
    await management('/exam-queue/mine/count').expect(403)
    await management(`/exams/${id}/attachments`).expect(200)
    await management(`/exams/${id}/prior-studies`).expect(200)
    await f.api('post', `/exams/${id}/images/download`).set('X-Portal-Kind', 'configuracoes').expect(404)
    await f.api('post', `/exams/${id}/attachments`).set('X-Portal-Kind', 'configuracoes').expect(403)
    await management(`/exams/${id}/report`).expect(403)
    const { api, membership } = await f.technician()
    await f.database.query("UPDATE company_memberships SET allowed_portals=ARRAY['configuracoes']::varchar[] WHERE id=$1", [membership.id])
    await api('get', '/exam-queue').set('X-Portal-Kind', 'configuracoes').expect(403)
    await api('get', `/exams/${id}/attachments`).set('X-Portal-Kind', 'configuracoes').expect(403)
  }, 20000)
})
