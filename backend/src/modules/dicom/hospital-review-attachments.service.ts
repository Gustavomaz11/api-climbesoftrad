import { BadRequestException, ConflictException, Injectable, NotFoundException, PayloadTooLargeException, ServiceUnavailableException } from '@nestjs/common'
import { createHash, randomUUID } from 'node:crypto'
import { DataSource, IsNull, type EntityManager } from 'typeorm'
import { ExamAttachmentEntity } from '../../database/entities/exam-attachment.entity'
import { ExamEntity } from '../../database/entities/exam.entity'
import { HospitalIntakeEntity } from '../../database/entities/hospital-intake.entity'
import type { HospitalReferralRouteEntity } from '../../database/entities/hospital-referral-route.entity'
import { StoredObjectEntity } from '../../database/entities/stored-object.entity'
import type { CompanyAccessContext } from '../companies/company-context.contracts'
import { OperationalAuditService } from '../companies/operational-audit.service'
import { examAttachmentMaxBytes } from '../exam-attachments/exam-attachment.policy'
import { hospitalFileAccess, hospitalPreviewTypes } from '../exam-attachments/hospital-file-access'
import { hospitalFileType } from '../exams/uploaded-file-security'
import { R2ObjectStorage } from '../exams/r2-object-storage.service'
import { assertHospitalDraft, HospitalIntakeAccessService } from './hospital-intake-access.service'
import { HospitalReceiptService } from './hospital-receipt.service'
import { dicomAttachmentExtension, dicomDisposition } from './dicom-download-name'
import { assertExamOperationallyWritable, assertNotPriorExam } from '../exam-workflow/workflow-mutation-policy'

@Injectable()
export class HospitalReviewAttachmentsService {
  constructor(private readonly db: DataSource, private readonly access: HospitalIntakeAccessService,
    private readonly receipt: HospitalReceiptService, private readonly storage: R2ObjectStorage,
    private readonly audit: OperationalAuditService) {}

  async list(intakeId: string, manager = this.db.manager) {
    const rows = await manager.getRepository(StoredObjectEntity).createQueryBuilder('file')
      .select(['file.id', 'file.originalName', 'file.sizeBytes', 'file.contentType', 'file.examId'])
      .where({ hospitalIntakeId: intakeId, status: 'STORED' })
      .andWhere(`NOT EXISTS (SELECT 1 FROM exam_attachments a
        WHERE a.object_id=file.id AND a.prior_exam_request_id IS NOT NULL)`)
      .orderBy('file.createdAt', 'ASC').addOrderBy('file.id', 'ASC').getMany()
    return rows.map(row => ({ id: row.id, name: row.originalName, contentType: row.contentType, sizeBytes: row.sizeBytes, sent: !!row.examId }))
  }

  async add(intakeId: string, version: number, file: Express.Multer.File | undefined, filename: string | undefined, context: CompanyAccessContext) {
    const intake = await this.access.require(intakeId, context)
    assertHospitalDraft(intake, version)
    await this.receipt.assertReady(intake)
    return this.storeFile(intake, file, filename, context, object => this.edit(intakeId, version, context, async manager => {
      await manager.getRepository(StoredObjectEntity).update(object.id, { status: 'STORED' })
      await this.audit.record(context, { action: 'HOSPITAL_ATTACHMENT_ADDED', resourceType: 'hospital-intake',
        resourceId: intakeId, unitId: intake.unitId, metadata: { objectId: object.id, sizeBytes: object.sizeBytes } }, manager)
    }))
  }

  async addPriorExam(intakeId: string, requestId: string, file: Express.Multer.File | undefined, filename: string | undefined, context: CompanyAccessContext) {
    const intake = await this.access.require(intakeId, context)
    const requests = await this.db.query<Array<{ id: string }>>('SELECT id FROM hospital_prior_exam_requests WHERE id=$1 AND intake_id=$2', [requestId, intakeId])
    if (!requests.length) throw new NotFoundException('Solicitação não encontrada para este envio.')
    return this.storeFile(intake, file, filename, context, object => this.db.transaction(async manager => {
      const source = await this.access.lock(intakeId, context, manager)
      if (!source.examId || !source.recipientCompanyId || !source.recipientUnitId || (!source.submittedAt && source.status !== 'SUBMITTED'))
        throw new ConflictException('A solicitação precisa estar vinculada ao exame enviado.')
      const exam = await manager.getRepository(ExamEntity).findOne({ where: { id: source.examId,
        companyId: source.recipientCompanyId, unitId: source.recipientUnitId }, lock: { mode: 'pessimistic_write' } })
      if (!exam) throw new NotFoundException('Exame de destino indisponível.')
      const objects = manager.getRepository(StoredObjectEntity)
      const existing = await manager.getRepository(ExamAttachmentEntity).findOne({
        where: { priorExamRequestId: requestId, examId: exam.id, companyId: exam.companyId,
          object: { hospitalIntakeId: intakeId, sha256: object.sha256, originalName: object.originalName, status: 'STORED' } },
        relations: { object: true },
      })
      if (existing) {
        await objects.update(object.id, { status: 'UNREFERENCED' })
        return { id: existing.object.id, name: existing.object.originalName, contentType: existing.object.contentType, sizeBytes: existing.object.sizeBytes, sent: true }
      }
      assertExamOperationallyWritable(exam)
      assertNotPriorExam(exam)
      await objects.update(object.id, { status: 'STORED' })
      await this.publishObject(object, source, exam.id, { recipientCompanyId: exam.companyId, recipientUnitId: exam.unitId }, context, manager, requestId)
      return { id: object.id, name: object.originalName, contentType: object.contentType, sizeBytes: object.sizeBytes, sent: true }
    }))
  }

  private async storeFile<T>(intake: HospitalIntakeEntity, file: Express.Multer.File | undefined, filename: string | undefined,
    context: CompanyAccessContext, commit: (object: StoredObjectEntity) => Promise<T>) {
    if (!file) throw new BadRequestException('Selecione um arquivo.')
    if (file.buffer.length > examAttachmentMaxBytes) throw new PayloadTooLargeException('Cada anexo pode ter até 10 MB.')
    const name = (filename || file.originalname).split(/[\\/]/).pop()?.replace(/\p{Cc}/gu, '').trim()
    if (!name || Array.from(name).length > 255) throw new BadRequestException('Nome de arquivo inválido.')
    const intakeId = intake.id
    const id = randomUUID()
    const objects = this.db.getRepository(StoredObjectEntity)
    const object = await objects.save(objects.create({
      id, hospitalIntakeId: intakeId, companyId: intake.companyId, examId: null,
      originalName: name, sizeBytes: file.buffer.length, sha256: createHash('sha256').update(file.buffer).digest('hex'),
      storageKey: `hospital-attachments/${intake.companyId}/${intake.unitId}/${intakeId}/${id}`,
      contentType: hospitalFileType(file.buffer), createdByUserId: context.userId, status: 'REGISTERED',
    }))
    try {
      const encoded = encodeURIComponent(name).replace(/['()*]/g, char => '%' + char.charCodeAt(0).toString(16))
      const disposition = hospitalPreviewTypes.has(object.contentType) ? 'inline' : 'attachment'
      const contentDisposition = object.contentType === 'application/dicom'
        ? dicomDisposition(intake.submittedFields?.patientName || intake.fields.patientName, dicomAttachmentExtension(name))
        : disposition + "; filename*=UTF-8''" + encoded
      await this.storage.put(object.storageKey, {
        body: file.buffer, contentType: object.contentType, cacheControl: 'private, no-store',
        contentDisposition, metadata: { sha256: object.sha256 },
      })
      return await commit(object)
    } catch (error) {
      await objects.update({ id, status: 'REGISTERED' }, { status: 'UNREFERENCED' })
      throw error
    }
  }

  async remove(intakeId: string, id: string, version: number, context: CompanyAccessContext) {
    return this.edit(intakeId, version, context, async (manager, intake) => {
      const result = await manager.getRepository(StoredObjectEntity).update({
        id, companyId: intake.companyId, hospitalIntakeId: intakeId, status: 'STORED', examId: IsNull(),
      }, { status: 'UNREFERENCED' })
      if (!result.affected) throw new NotFoundException('Anexo do rascunho não encontrado.')
      await this.audit.record(context, { action: 'HOSPITAL_ATTACHMENT_REMOVED', resourceType: 'hospital-intake',
        resourceId: intakeId, unitId: intake.unitId, metadata: { objectId: id } }, manager)
    })
  }

  private edit(intakeId: string, version: number, context: CompanyAccessContext,
    change: (manager: EntityManager, intake: HospitalIntakeEntity) => Promise<void>) {
    return this.db.transaction(async manager => {
      const intake = await this.access.lock(intakeId, context, manager)
      assertHospitalDraft(intake, version)
      await this.receipt.assertReady(intake, manager)
      await change(manager, intake)
      intake.version++
      await manager.save(intake)
      return { version: intake.version, attachments: await this.list(intakeId, manager) }
    })
  }

  async download(intakeId: string, id: string, context: CompanyAccessContext) {
    const intake = await this.access.require(intakeId, context)
    const object = await this.db.getRepository(StoredObjectEntity).findOneBy({ hospitalIntakeId: intake.id, id, status: 'STORED' })
    if (!object) throw new NotFoundException('Anexo não encontrado.')
    await this.checkObject(object)
    return this.audit.external(context, { action: 'EXAM_ATTACHMENT_ACCESSED', resourceType: 'hospital-intake',
      resourceId: intake.id, unitId: intake.unitId, metadata: { objectId: id } },
      () => hospitalFileAccess(this.storage, object, 300, intake.submittedFields?.patientName || intake.fields.patientName))
  }

  async publish(intake: HospitalIntakeEntity, examId: string, route: HospitalReferralRouteEntity, context: CompanyAccessContext, manager: EntityManager) {
    const objects = manager.getRepository(StoredObjectEntity)
    const pending = await objects.findBy({ hospitalIntakeId: intake.id, companyId: intake.companyId, examId: IsNull(), status: 'STORED' })
    for (const object of pending) await this.publishObject(object, intake, examId, route, context, manager)
  }

  private async publishObject(object: StoredObjectEntity, intake: HospitalIntakeEntity, examId: string,
    route: Pick<HospitalReferralRouteEntity, 'recipientCompanyId' | 'recipientUnitId'>, context: CompanyAccessContext, manager: EntityManager, requestId?: string) {
    await this.checkObject(object)
    // The original bytes stay at their private key when ownership moves to the recipient.
    await manager.getRepository(StoredObjectEntity).update(object.id, { companyId: route.recipientCompanyId, examId })
    const attachment = await manager.getRepository(ExamAttachmentEntity).save({
      companyId: route.recipientCompanyId, examId, objectId: object.id, category: 'HOSPITAL',
      priorExamRequestId: requestId ?? null,
      validationStatus: 'APPROVED', createdByUserId: object.createdByUserId,
    })
    await this.audit.record({ ...context, companyId: route.recipientCompanyId }, {
      action: 'EXAM_ATTACHMENT_CREATED', resourceType: 'exam', resourceId: examId, unitId: route.recipientUnitId,
      metadata: { attachmentId: attachment.id, objectId: object.id, intakeId: intake.id, category: 'HOSPITAL', ...(requestId ? { requestId } : {}) },
    }, manager)
  }

  private async checkObject(object: StoredObjectEntity) {
    const stat = await this.storage.stat(object.storageKey).catch(() => { throw new ServiceUnavailableException('Armazenamento de anexos indisponível.') })
    if (!stat || stat.sha256 !== object.sha256 || stat.sizeBytes !== object.sizeBytes)
      throw new ConflictException('Um anexo está indisponível ou tem integridade divergente.')
  }
}
