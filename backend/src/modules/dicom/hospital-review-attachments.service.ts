import { BadRequestException, ConflictException, Injectable, NotFoundException, PayloadTooLargeException, ServiceUnavailableException } from '@nestjs/common'
import { createHash, randomUUID } from 'node:crypto'
import { DataSource, IsNull, type EntityManager } from 'typeorm'
import { ExamAttachmentEntity } from '../../database/entities/exam-attachment.entity'
import { HospitalIntakeEntity } from '../../database/entities/hospital-intake.entity'
import type { HospitalReferralRouteEntity } from '../../database/entities/hospital-referral-route.entity'
import { StoredObjectEntity } from '../../database/entities/stored-object.entity'
import type { CompanyAccessContext } from '../companies/company-context.contracts'
import { OperationalAuditService } from '../companies/operational-audit.service'
import { examAttachmentMaxBytes } from '../exam-attachments/exam-attachment.policy'
import { R2ObjectStorage } from '../exams/r2-object-storage.service'
import { assertHospitalDraft, HospitalIntakeAccessService } from './hospital-intake-access.service'
import { HospitalReceiptService } from './hospital-receipt.service'

@Injectable()
export class HospitalReviewAttachmentsService {
  constructor(private readonly db: DataSource, private readonly access: HospitalIntakeAccessService,
    private readonly receipt: HospitalReceiptService, private readonly storage: R2ObjectStorage,
    private readonly audit: OperationalAuditService) {}

  async list(intakeId: string, manager = this.db.manager) {
    const rows = await manager.getRepository(StoredObjectEntity).find({
      where: { hospitalIntakeId: intakeId, status: 'STORED' },
      select: { id: true, originalName: true, sizeBytes: true, examId: true },
      order: { createdAt: 'ASC', id: 'ASC' },
    })
    return rows.map(row => ({ id: row.id, name: row.originalName, sizeBytes: row.sizeBytes, sent: !!row.examId }))
  }

  async add(intakeId: string, version: number, file: Express.Multer.File | undefined, filename: string | undefined, context: CompanyAccessContext) {
    if (!file) throw new BadRequestException('Selecione um arquivo.')
    if (file.buffer.length > examAttachmentMaxBytes) throw new PayloadTooLargeException('Cada anexo pode ter até 10 MB.')
    const name = (filename || file.originalname).split(/[\\/]/).pop()?.replace(/[\u0000-\u001f\u007f]/gu, '').trim()
    if (!name || Array.from(name).length > 255) throw new BadRequestException('Nome de arquivo inválido.')
    const intake = await this.access.require(intakeId, context)
    assertHospitalDraft(intake, version)
    await this.receipt.assertReady(intake)
    const id = randomUUID()
    const objects = this.db.getRepository(StoredObjectEntity)
    const object = await objects.save(objects.create({
      id, hospitalIntakeId: intakeId, companyId: intake.companyId, examId: null,
      originalName: name, sizeBytes: file.buffer.length, sha256: createHash('sha256').update(file.buffer).digest('hex'),
      storageKey: `hospital-attachments/${intake.companyId}/${intake.unitId}/${intakeId}/${id}`,
      contentType: 'application/octet-stream', createdByUserId: context.userId, status: 'REGISTERED',
    }))
    try {
      const encoded = encodeURIComponent(name).replace(/['()*]/g, char => '%' + char.charCodeAt(0).toString(16))
      await this.storage.put(object.storageKey, {
        body: file.buffer, contentType: object.contentType, cacheControl: 'private, no-store',
        contentDisposition: "attachment; filename*=UTF-8''" + encoded, metadata: { sha256: object.sha256 },
      })
      return await this.edit(intakeId, version, context, async manager => {
        await manager.getRepository(StoredObjectEntity).update(id, { status: 'STORED' })
        await this.audit.record(context, { action: 'HOSPITAL_ATTACHMENT_ADDED', resourceType: 'hospital-intake',
          resourceId: intakeId, unitId: intake.unitId, metadata: { objectId: id, sizeBytes: object.sizeBytes } }, manager)
      })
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
    const url = await this.audit.external(context, { action: 'EXAM_ATTACHMENT_ACCESSED', resourceType: 'hospital-intake',
      resourceId: intake.id, unitId: intake.unitId, metadata: { objectId: id } }, () => this.storage.signedGetUrl(object.storageKey, 300))
    return { url }
  }

  async publish(intake: HospitalIntakeEntity, examId: string, route: HospitalReferralRouteEntity, context: CompanyAccessContext, manager: EntityManager) {
    const objects = manager.getRepository(StoredObjectEntity)
    const pending = await objects.findBy({ hospitalIntakeId: intake.id, companyId: intake.companyId, examId: IsNull(), status: 'STORED' })
    for (const object of pending) {
      await this.checkObject(object)
      // The private bytes stay at their original key. Ownership and the exam link move together on confirmation.
      await objects.update(object.id, { companyId: route.recipientCompanyId, examId })
      const attachment = await manager.getRepository(ExamAttachmentEntity).save({
        companyId: route.recipientCompanyId, examId, objectId: object.id, category: 'HOSPITAL',
        validationStatus: 'APPROVED', createdByUserId: object.createdByUserId,
      })
      await this.audit.record({ ...context, companyId: route.recipientCompanyId }, {
        action: 'EXAM_ATTACHMENT_CREATED', resourceType: 'exam', resourceId: examId, unitId: route.recipientUnitId,
        metadata: { attachmentId: attachment.id, objectId: object.id, intakeId: intake.id, category: 'HOSPITAL' },
      }, manager)
    }
  }

  private async checkObject(object: StoredObjectEntity) {
    const stat = await this.storage.stat(object.storageKey).catch(() => { throw new ServiceUnavailableException('Armazenamento de anexos indisponível.') })
    if (!stat || stat.sha256 !== object.sha256 || stat.sizeBytes !== object.sizeBytes)
      throw new ConflictException('Um anexo está indisponível ou tem integridade divergente.')
  }
}
