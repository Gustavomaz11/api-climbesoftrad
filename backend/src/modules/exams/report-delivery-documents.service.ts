import { createHash } from 'node:crypto'
import { ConflictException, Injectable, NotFoundException } from '@nestjs/common'
import { DataSource, type EntityManager } from 'typeorm'
import { ExamAttachmentEntity, type ExamAttachmentCategory } from '../../database/entities/exam-attachment.entity'
import type { CompanyAccessContext } from '../companies/company-context.contracts'
import { OperationalAuditService } from '../companies/operational-audit.service'
import { hospitalFileAccess } from '../exam-attachments/hospital-file-access'
import { ExamPrescriptionsService } from './exam-prescriptions.service'
import { R2ObjectStorage } from './r2-object-storage.service'
import type { CompletedReportRow } from './report-completion.contracts'

interface DeliveryAttachment {
  id: string
  objectId: string
  sha256: string
  name: string
  category: ExamAttachmentCategory
  contentType: string
  sizeBytes: number
}

export type HospitalDeliveryRow = CompletedReportRow & {
  prescription: Awaited<ReturnType<ExamPrescriptionsService['forHospitalDelivery']>>['prescription']
  attachments: DeliveryAttachment[]
}

@Injectable()
export class ReportDeliveryDocumentsService {
  constructor(
    private readonly db: DataSource,
    private readonly prescriptions: ExamPrescriptionsService,
    private readonly objects: R2ObjectStorage,
    private readonly audit: OperationalAuditService,
  ) {}

  private async collect(examId: string, companyId: string, manager: EntityManager) {
    // The sender can also be a receptionist or administrator. Use the file's author.
    const attachments = await manager.query<DeliveryAttachment[]>(`
      SELECT a.id, a.category, o.id AS "objectId", o.sha256, o.original_name AS name,
        o.content_type AS "contentType", o.size_bytes AS "sizeBytes"
      FROM exam_attachments a
      JOIN auth_users u ON u.id=a.created_by_user_id AND u.role='DOCTOR'
      JOIN stored_objects o ON o.id=a.object_id AND o.company_id=a.company_id AND o.exam_id=a.exam_id
      WHERE a.exam_id=$1 AND a.company_id=$2 AND a.superseded_at IS NULL
        AND a.category<>'HOSPITAL' AND a.prior_exam_request_id IS NULL AND o.hospital_intake_id IS NULL
        AND a.validation_status='APPROVED' AND o.status='STORED'
      ORDER BY a.created_at, a.id`, [examId, companyId])
    const { prescription, unsigned } = await this.prescriptions.forHospitalDelivery(examId)
    return { attachments, prescription, unsigned }
  }

  private fingerprint(examId: string, originCompanyId: string | null, originUnitId: string | null,
    files: Awaited<ReturnType<ReportDeliveryDocumentsService['collect']>>) {
    return createHash('sha256').update(JSON.stringify([examId, originCompanyId, originUnitId, files])).digest('hex')
  }

  async signaturePreview(examId: string, companyId: string, origin: { company_id: string; unit_id: string }) {
    const files = await this.collect(examId, companyId, this.db.manager)
    return {
      deliveryHash: this.fingerprint(examId, origin.company_id, origin.unit_id, files),
      documents: { attachmentCount: files.attachments.length, hasPrescription: !!files.prescription, unsignedPrescription: files.unsigned },
    }
  }

  async preview(examId: string, companyId: string) {
    const { attachments, prescription, unsigned } = await this.collect(examId, companyId, this.db.manager)
    return { attachmentCount: attachments.length, hasPrescription: !!prescription, unsignedPrescription: unsigned }
  }

  async capture(row: CompletedReportRow, manager: EntityManager, expectedHash?: string | null) {
    const files = await this.collect(row.exam_id, row.company_id, manager)
    if (expectedHash !== undefined && expectedHash !== this.fingerprint(row.exam_id, row.origin_company_id, row.origin_unit_id, files))
      throw new ConflictException('O destino ou os documentos mudaram. Confira o envio novamente antes de assinar.')
    const { attachments, prescription } = files
    await manager.query(`INSERT INTO exam_report_delivery_documents(completion_id, prescription, attachments)
      VALUES ($1, $2, $3)`, [row.id, prescription ? JSON.stringify(prescription) : null, JSON.stringify(attachments)])
    return { attachmentCount: attachments.length, hasPrescription: !!prescription }
  }

  async open(row: HospitalDeliveryRow, id: string, context: CompanyAccessContext) {
    const file = row.attachments.find(item => item.id === id)
    if (!file) throw new NotFoundException('Anexo não encontrado neste laudo.')
    const attachment = await this.db.getRepository(ExamAttachmentEntity).findOne({
      where: {
        id, companyId: row.company_id, examId: row.exam_id, objectId: file.objectId,
        validationStatus: 'APPROVED', category: file.category,
      },
      relations: { object: true },
    })
    const object = attachment?.object
    if (!object || object.companyId !== row.company_id || object.examId !== row.exam_id ||
      object.status !== 'STORED' || object.sha256 !== file.sha256 || object.contentType !== file.contentType)
      throw new ConflictException('Anexo indisponível para consulta.')
    const stat = await this.objects.stat(object.storageKey)
    if (!stat || stat.sha256 !== file.sha256 || stat.sizeBytes !== file.sizeBytes)
      throw new ConflictException('Não foi possível confirmar a integridade do anexo.')
    const expiresIn = 300
    const access = await this.audit.external(context, {
      action: 'EXAM_ATTACHMENT_ACCESSED', resourceType: 'report', resourceId: row.id, unitId: row.origin_unit_id,
      metadata: { examId: row.exam_id, attachmentId: id, version: row.version, expiresIn },
    }, () => hospitalFileAccess(this.objects, object, expiresIn, row.snapshot.exam.patientName))
    return { id, name: file.name, sizeBytes: file.sizeBytes, ...access,
      expiresAt: new Date(Date.now() + expiresIn * 1000) }
  }
}
