import type { EntityManager } from 'typeorm'
import type { ExamEntity } from '../../database/entities/exam.entity'
import { companyTestContext as context } from '../../../test/company-test-context'
import type { ExamAccessService } from './exam-access.service'
import type { OperationalAuditService } from '../companies/operational-audit.service'
import type { CompanyPresentationService } from '../companies/company-presentation.service'
import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common'
import { ExamPrescriptionsService } from './exam-prescriptions.service'
import type { R2ObjectStorage } from './r2-object-storage.service'
import type { PrescriptionProtocolsService } from '../contrast-protocols/prescription-protocols.service'
import type { WorkflowStoreService } from '../exam-workflow/workflow-store.service'

const exam = {
  id: '7fb1e38b-685d-4cb2-9dc6-24ab39808267',
  companyId: context.companyId,
  unitId: context.unitIds[0],
  unit: { name: 'Hospital A' },
  patientName: 'Maria dos Santos',
  studyDescription: 'Ressonância magnética do joelho',
  performedAt: new Date('2026-08-23T15:04:00.000Z'),
  modality: 'MR',
} as ExamEntity

const image = {
  id: 'a19a2fba-7cb2-40ff-b11e-315fc404fc90', dataUrl: 'data:image/png;base64,AA==',
  sha256: 'a'.repeat(64), registeredAt: '2026-12-12T14:00:00.000Z',
}
const physician = {
  name: 'Dra. Ana Oliveira', specialty: 'Radiologia e Diagnóstico por Imagem',
  crm: 'CRM/SE 123456', signature_image: image, registry_profile: null, uf: 'SE',
}
const content = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Prescrição de teste.' }] }] }
const request = { content, signatureId: image.id }

describe('ExamPrescriptionsService', () => {
  const findExam = jest.fn<Promise<ExamEntity | null>, [unknown]>()
  const query = jest.fn<Promise<unknown[]>, [string, unknown[]]>()
  const manager = { query } as unknown as EntityManager
  const readText = jest.fn<Promise<string | null>, [string]>()
  const put = jest.fn<
    Promise<void>,
    [string, { body: Buffer | string; contentType: string; cacheControl: string }]
  >()
  const signedGetUrl = jest.fn<Promise<string>, [string]>()
  const objects = { readText, put, signedGetUrl } as unknown as R2ObjectStorage
  const service = new ExamPrescriptionsService(
    objects,
    { require: findExam } as unknown as ExamAccessService,
    {
      external: (_context: unknown, _event: unknown, operation: () => Promise<unknown>) =>
        operation(),
    } as unknown as OperationalAuditService,
    {
      current: () =>
        Promise.resolve({
          effective: { headerText: 'Company A', footerText: '', signatureText: 'Doctor A' },
        }),
    } as unknown as CompanyPresentationService,
    {} as PrescriptionProtocolsService,
    { writable: async (_id: string, _context: unknown, operation: (exam: ExamEntity, manager: EntityManager) => Promise<unknown>) => {
      const authorized = await findExam({ id: _id })
      return operation(authorized!, manager)
    } } as WorkflowStoreService,
  )

  beforeEach(() => {
    jest.clearAllMocks()
    findExam.mockResolvedValue(exam)
    query.mockResolvedValue([physician])
    put.mockResolvedValue()
  })

  it('signs with the authenticated physician profile', async () => {
    const result = await service.sign(exam.id, request, context)
    expect(query).toHaveBeenCalledWith(expect.any(String), [context.userId, exam.unitId])

    expect(result.signature).toMatchObject({
      userId: context.userId,
      name: physician.name,
      specialty: physician.specialty, image,
      crm: physician.crm,
    })
    const storedInput = put.mock.calls[0]?.[1]
    expect(typeof storedInput?.body).toBe('string')
    const stored = JSON.parse(String(storedInput?.body)) as {
      signature: { name: string; specialty: string; crm: string }
    }
    expect(stored.signature).toEqual(
      expect.objectContaining({
        name: physician.name,
        specialty: physician.specialty, image,
        crm: physician.crm,
      }),
    )
  })

  it('rejects a signature from an administrator without a physician profile', async () => {
    await expect(service.sign(exam.id, request, { ...context, role: 'ADMIN' })).rejects.toBeInstanceOf(ForbiddenException)
    expect(put).not.toHaveBeenCalled()
  })

  it('rejects a missing profile image and a selection that was replaced before confirmation', async () => {
    query.mockResolvedValueOnce([{ ...physician, signature_image: null }])
    await expect(service.sign(exam.id, request, context)).rejects.toBeInstanceOf(ForbiddenException)
    await expect(service.sign(exam.id, { ...request, signatureId: 'previous' }, context)).rejects.toBeInstanceOf(ConflictException)
    expect(put).not.toHaveBeenCalled()
  })

  it('does not apply the current profile image to a historical prescription signed without one', async () => {
    readText.mockResolvedValueOnce(JSON.stringify({
      version: 1, examId: exam.id, updatedByUserId: context.userId, content,
      signature: { userId: context.userId, signedAt: new Date().toISOString() },
    }))
    await expect(service.forHospitalDelivery(exam.id)).resolves.toEqual({ prescription: null, unsigned: true })
    expect(query).not.toHaveBeenCalled()
  })

  it('removes the previous signature when the content is edited and saved', async () => {
    const result = await service.save(exam.id, { content: { type: 'doc' } }, context)

    expect(result.signature).toBeNull()
    const storedInput = put.mock.calls[0]?.[1]
    const stored = JSON.parse(String(storedInput?.body)) as { signature: unknown }
    expect(stored.signature).toBeNull()
  })

  it('omits empty prescriptions and never forwards another exam’s image or an unverifiable signature', async () => {
    const saved = {
      version: 1, examId: exam.id, updatedByUserId: context.userId,
      signature: { userId: context.userId, signedAt: new Date().toISOString(), image },
    }
    readText.mockResolvedValueOnce(JSON.stringify({ ...saved, content: { type: 'doc', content: [{ type: 'paragraph' }] } }))
    await expect(service.forHospitalDelivery(exam.id)).resolves.toEqual({ prescription: null, unsigned: false })
    const content = { type: 'doc', content: [{ type: 'image', attrs: { storageKey: 'prescriptions/other/images/1.png' } }] }
    readText.mockResolvedValueOnce(JSON.stringify({ ...saved, content }))
    await expect(service.forHospitalDelivery(exam.id)).rejects.toBeInstanceOf(BadRequestException)
    readText.mockResolvedValueOnce(JSON.stringify({ ...saved, updatedByUserId: 'another', content }))
    await expect(service.forHospitalDelivery(exam.id)).rejects.toBeInstanceOf(ConflictException)
    readText.mockResolvedValueOnce('{')
    await expect(service.forHospitalDelivery(exam.id)).rejects.toBeInstanceOf(ConflictException)
  })
})
