import { ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common'
import { DataSource, type EntityManager } from 'typeorm'
import type { WorkflowState } from '../exam-workflow/workflow.contracts'
import type { ExamEntity } from '../../database/entities/exam.entity'
import { assertReportEditing } from './report-assignment.policy'
import type { CompanyAccessContext } from '../companies/company-context.contracts'
import { OperationalAuditService } from '../companies/operational-audit.service'
import { WorkflowStoreService } from '../exam-workflow/workflow-store.service'
import { R2ExamReportStorage } from './r2-exam-report-storage.service'
import { hydrateCompletedContent } from './completed-report-document'
import type { CompletedReportRow, SendReportDto } from './report-completion.contracts'
import { ReportDeliveryDocumentsService, type HospitalDeliveryRow } from './report-delivery-documents.service'
import { hospitalReportOrigin } from './report-origin.policy'
import {assertRevisionAuthorized} from './report-revision.policy'
import { assertNotPriorExam } from '../exam-workflow/workflow-mutation-policy'

@Injectable()
export class ReportDeliveryService {
  constructor(private readonly db: DataSource, private readonly workflow: WorkflowStoreService,
    private readonly audit: OperationalAuditService, private readonly storage: R2ExamReportStorage,
    private readonly documents: ReportDeliveryDocumentsService) {}
  async document(row: CompletedReportRow) {
    return { ...row.snapshot, content: await hydrateCompletedContent(row.snapshot.content, this.storage), id: row.id,
      examId: row.exam_id, finalizedAt: row.finalized_at, sentAt: row.sent_at, version: row.version, previousVersionId:row.previous_version_id, revisionReason:row.revision_reason, physicianUserId:row.physician_user_id, digitallySigned: false }
  }
  async get(id: string, context: CompanyAccessContext, historical = false) {
    this.workflow.permission(context, 'reports.view')
    const exam = await this.workflow.exam(id, context)
    const [row] = await this.db.query<CompletedReportRow[]>('SELECT * FROM exam_report_completions WHERE exam_id=$1 ORDER BY version DESC LIMIT 1', [id])
    if (row && !historical && !exam.isPriorExam && ['IN_PROGRESS','TYPED'].includes(exam.workflowState)) {
      const [draft]=await this.db.query<Array<{base_completion_id:string|null}>>('SELECT base_completion_id FROM exam_report_drafts WHERE exam_id=$1',[id])
      if(draft?.base_completion_id===row.id) {
        if(exam.reportingUserId===context.userId) return {completion:null}
        if(exam.workflowState==='TYPED' && context.role==='DOCTOR') {
          try{await assertRevisionAuthorized(row,context,this.db.manager);return {completion:null}}catch(error){if(!(error instanceof ForbiddenException))throw error}
        }
      }
    }
    if(row) await this.audit.record(context,{action:'REPORT_VERSION_ACCESSED',resourceType:'exam',resourceId:id,unitId:row.unit_id,metadata:{completionId:row.id,version:row.version}})
    return row ? this.document(row) : { completion: null }
  }
  async signaturePreview(id: string, context: CompanyAccessContext) {
    if (context.role !== 'DOCTOR') throw new ForbiddenException('Somente o médico pode assinar o laudo.')
    const exam = await this.workflow.exam(id, context)
    assertReportEditing(exam, context)
    const origin = await hospitalReportOrigin(exam, this.db.manager)
    if (!origin) return { originUnitName: null, documents: null, deliveryHash: null }
    this.workflow.permission(context, 'reports.deliver')
    return { originUnitName: origin.name, ...await this.documents.signaturePreview(id, exam.companyId, origin) }
  }
  async preview(id: string, context: CompanyAccessContext) {
    this.workflow.permission(context, 'reports.deliver')
    const exam = await this.workflow.exam(id, context)
    assertNotPriorExam(exam)
    const [latest] = await this.db.query<Array<{ sent_at: Date | null }>>(
      'SELECT sent_at FROM exam_report_completions WHERE exam_id=$1 ORDER BY version DESC LIMIT 1', [id])
    if (!latest || latest.sent_at || !['SIGNED', 'RESIGNED', 'REVALIDATED'].includes(exam.workflowState) || exam.archivedAt)
      throw new ConflictException('O exame não está disponível para envio.')
    return this.documents.preview(id, exam.companyId)
  }
  async send(id: string, dto: SendReportDto, context: CompanyAccessContext) {
    this.workflow.permission(context, 'reports.deliver')
    const row = await this.db.transaction(async manager => {
      const exam = await this.workflow.exam(id, context, manager, true)
      assertNotPriorExam(exam)
      const [completed] = await manager.query<CompletedReportRow[]>('SELECT * FROM exam_report_completions WHERE exam_id=$1 AND id=$2 FOR UPDATE', [id, dto.completionId])
      if (!completed) throw new ConflictException('Finalize o laudo antes de enviá-lo ao hospital.')
      const [latest]=await manager.query<Array<{id:string}>>('SELECT id FROM exam_report_completions WHERE exam_id=$1 ORDER BY version DESC LIMIT 1',[id])
      if(latest?.id!==completed.id) throw new ConflictException('Somente a versão mais recente pode ser enviada.')
      return this.deliverLocked(exam, completed, context, manager)
    })
    return { id: row.id, sentAt: row.sent_at }
  }
  // The caller holds the exam lock and has selected or inserted the latest version.
  async deliverLocked(exam: ExamEntity, completed: CompletedReportRow, context: CompanyAccessContext,
    manager: EntityManager, deliveryHash?: string | null) {
    this.workflow.permission(context, 'reports.deliver')
    const id = exam.id
    if (completed.sent_at) return completed
    if (!completed.snapshot.signature) throw new ConflictException('O laudo precisa da assinatura em imagem do médico antes do envio.')
    if (!['SIGNED','RESIGNED','REVALIDATED'].includes(exam.workflowState) || exam.archivedAt) throw new ConflictException('O exame não está disponível para envio.')
    if (exam.evidenceVersion !== completed.snapshot.evidenceVersion) throw new ConflictException('As evidências do exame mudaram após a finalização. Solicite revisão antes do envio.')
    if (!completed.origin_unit_id) throw new ConflictException('O exame não possui hospital de origem vinculado ao envio.')
    const [units] = await manager.query<Array<{ active: boolean }>>(
      'SELECT active FROM hospital_units WHERE id=$1 AND company_id=$2', [exam.unitId, exam.companyId])
    if (!units?.active) throw new ConflictException('Hospital inativo: envio indisponível.')
    const origin = await hospitalReportOrigin(exam, manager)
    if (!origin || origin.unit_id !== completed.origin_unit_id || origin.company_id !== completed.origin_company_id)
      throw new ConflictException('O hospital de origem não corresponde ao laudo assinado.')
    const included = await this.documents.capture(completed, manager, deliveryHash)
    const [sent] = await manager.query<CompletedReportRow[]>('WITH sent AS (UPDATE exam_report_completions SET sent_at=now(),sent_by_user_id=$2 WHERE id=$1 RETURNING *) SELECT * FROM sent', [completed.id, context.userId])
    await this.audit.record(context, { action: 'REPORT_DELIVERED', resourceType: 'exam', resourceId: id, unitId: exam.unitId,
      metadata: { completionId: completed.id, originUnitId: completed.origin_unit_id, contentHash: completed.content_hash, ...included } }, manager)
    return sent!
  }
  async listHospital(context: CompanyAccessContext) {
    this.workflow.permission(context, 'hospital.results.view')
    const rows = await this.db.query<Array<CompletedReportRow & { attachmentCount: number; hasPrescription: boolean; workflowState: WorkflowState }>>(`
      SELECT latest.*, e.workflow_state AS "workflowState", COALESCE(jsonb_array_length(d.attachments), 0) AS "attachmentCount",
        (d.prescription IS NOT NULL) AS "hasPrescription"
      FROM (SELECT DISTINCT ON(exam_id) * FROM exam_report_completions WHERE origin_company_id=$1 AND sent_at IS NOT NULL
        AND ($2::boolean OR origin_unit_id=ANY($3::uuid[])) ORDER BY exam_id,version DESC) latest
      JOIN exams e ON e.id=latest.exam_id AND e.company_id=latest.company_id AND e.unit_id=latest.unit_id
      LEFT JOIN exam_report_delivery_documents d ON d.completion_id=latest.id
      ORDER BY latest.sent_at DESC LIMIT 200`, [context.companyId, context.allUnits, context.unitIds])
    return rows.map(row => ({ id: row.id, examId: row.exam_id, exam: row.snapshot.exam, physician: row.snapshot.physician,
      attachmentCount: row.attachmentCount, hasPrescription: row.hasPrescription, workflowState: row.workflowState,
      originUnitId: row.origin_unit_id, originUnitName: row.snapshot.originUnitName, finalizedAt: row.finalized_at, sentAt: row.sent_at,version:row.version }))
  }
  async requireHospitalResult(id: string, context: CompanyAccessContext) {
    this.workflow.permission(context, 'hospital.results.view')
    const [row] = await this.db.query<HospitalDeliveryRow[]>(`
      SELECT c.*, d.prescription, COALESCE(d.attachments, '[]'::jsonb) AS attachments
      FROM exam_report_completions c LEFT JOIN exam_report_delivery_documents d ON d.completion_id=c.id
      WHERE c.id=$1 AND c.origin_company_id=$2 AND c.sent_at IS NOT NULL
        AND ($3::boolean OR c.origin_unit_id=ANY($4::uuid[]))`, [id, context.companyId, context.allUnits, context.unitIds])
    if (!row) throw new NotFoundException('Laudo não encontrado.')
    return row
  }
  async hospitalAttachment(id: string, attachmentId: string, context: CompanyAccessContext) {
    return this.documents.open(await this.requireHospitalResult(id, context), attachmentId, context)
  }
  async hospitalDocument(id: string, context: CompanyAccessContext) {
    const row = await this.requireHospitalResult(id, context)
    await this.audit.record(context, { action: 'HOSPITAL_RESULT_ACCESSED', resourceType: 'report', resourceId: row.id, unitId: row.origin_unit_id,
      metadata: { examId: row.exam_id, hasPrescription: !!row.prescription, attachmentCount: row.attachments.length } })
    return {
      ...await this.document(row),
      prescription: row.prescription ? {
        ...row.prescription, exam: row.snapshot.exam,
        content: await hydrateCompletedContent(row.prescription.content, this.storage),
      } : null,
      attachments: row.attachments.map(({ id, name, sizeBytes, contentType, category }) =>
        ({ id, name, sizeBytes, contentType, category })),
    }
  }
}
