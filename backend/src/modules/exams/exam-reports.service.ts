import { BadRequestException, ConflictException, Injectable } from '@nestjs/common'
import { createHash, randomUUID } from 'node:crypto'
import type { ExamEntity } from '../../database/entities/exam.entity'
import { assertNotPriorExam } from '../exam-workflow/workflow-mutation-policy'
import type { CompanyAccessContext } from '../companies/company-context.contracts'
import { OperationalAuditService } from '../companies/operational-audit.service'
import { CompanyPresentationService } from '../companies/company-presentation.service'
import type { SaveExamReportDto } from './dto/save-exam-report.dto'
import { ExamAccessService } from './exam-access.service'
import { R2ExamReportStorage } from './r2-exam-report-storage.service'
import { assertUploadedFileSignature } from './uploaded-file-security'
import { WorkflowStoreService } from '../exam-workflow/workflow-store.service'
import { assertReportEditing, assertReportOwner } from './report-assignment.policy'
import { reportOriginName } from './report-origin.policy'
import { DataSource, type EntityManager } from 'typeorm'
import { ReportSessionStore } from '../exam-workflow/report-session-store.service'
import { ReportDraftStore } from './report-draft-store.service'
import { assertRevisionAuthorized, requireReportingDoctor } from './report-revision.policy'
import type { CompletedReportRow } from './report-completion.contracts'
import type { ReportCloseDto } from './report-lifecycle.contracts'

export interface ReportNode {
  type?: unknown
  attrs?: Record<string, unknown>
  content?: ReportNode[]
  [key: string]: unknown
}

const imageExtensions: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
}

@Injectable()
export class ExamReportsService {
  constructor(
    private readonly storage: R2ExamReportStorage,
    private readonly access: ExamAccessService,
    private readonly audit: OperationalAuditService,
    private readonly presentation: CompanyPresentationService,
    private readonly workflow: WorkflowStoreService,
    private readonly db:DataSource,
    private readonly sessions:ReportSessionStore,
    private readonly drafts:ReportDraftStore,
  ) {}

  async get(examId: string, context: CompanyAccessContext) {
    const exam = await this.access.require(examId, context)
    assertNotPriorExam(exam)
    if (exam.reportAssignedByUserId && context.role === 'DOCTOR') assertReportOwner(exam, context)
    const session=await this.sessions.current(examId)
    if(session && session.user_id!==context.userId) throw new ConflictException('O laudário está aberto por outro médico. Aguarde ou solicite encerramento à administração.')
    if(context.role==='DOCTOR' && exam.workflowState==='TYPED' && exam.reportingUserId && exam.reportingUserId!==context.userId)
      throw new ConflictException('Justifique a continuidade e assuma o laudo Digitado antes de abrir seu conteúdo.')
    const presentation = (
      await this.presentation.current(context.companyId, exam.unitId, context.userId)
    ).effective
    const [report, originUnitName] = await Promise.all([
      this.drafts.get(examId, context),
      reportOriginName(exam, this.db.manager),
    ])
    return {
      exam: { ...this.summary(exam), originUnitName },
      content: await this.hydrate(examId, report.content),
      updatedAt: report.has_content ? report.updated_at : null,
      presentation,
    }
  }

  async save(examId: string, dto: SaveExamReportDto, context: CompanyAccessContext) {
    return this.workflow.writable(examId, context, (exam, manager) => this.saveDraft(exam,dto,context,manager))
  }
  private async saveDraft(exam:ExamEntity,dto:SaveExamReportDto,context:CompanyAccessContext,manager:EntityManager) {
    await this.assertDraftWritable(exam,context,dto.clientId,manager)
    const saved=await this.drafts.save(exam.id,dto.content,context.userId,manager)
    await this.audit.record(context,{action:'REPORT_SAVED',resourceType:'exam',resourceId:exam.id,unitId:exam.unitId,
      metadata:{contentHash:saved.content_hash,baseCompletionId:saved.base_completion_id}},manager)
    return {updatedAt:saved.updated_at,contentHash:saved.content_hash}
  }
  private async assertDraftWritable(exam:ExamEntity,context:CompanyAccessContext,clientId:string|undefined,manager:EntityManager) {
    assertReportEditing(exam,context)
    await requireReportingDoctor(exam.unitId,context,manager)
    await this.sessions.assertOwner(exam.id,context,clientId,manager)
    const [completed]=await manager.query<CompletedReportRow[]>('SELECT * FROM exam_report_completions WHERE exam_id=$1 ORDER BY version DESC LIMIT 1',[exam.id])
    const draft=await this.drafts.get(exam.id,context,manager)
    if(completed) {
      if(draft.base_completion_id!==completed.id) throw new ConflictException('Laudo assinado: abra uma correção autorizada.')
      await assertRevisionAuthorized(completed,context,manager)
    }
  }
  async close(examId:string,dto:ReportCloseDto,context:CompanyAccessContext) {
    return this.db.transaction(async manager=>{
      const exam=await this.workflow.exam(examId,context,manager,true)
      const session=await this.sessions.current(examId,manager)
      if(!session || session.client_id!==dto.clientId || session.user_id!==context.userId) return {active:false}
      if(dto.content && exam.workflowState==='IN_PROGRESS') await this.saveDraft(exam,{clientId:dto.clientId,content:dto.content},context,manager)
      return this.sessions.close(exam,context,dto.clientId,manager)
    })
  }

  async uploadImage(examId: string, file: Express.Multer.File, context: CompanyAccessContext, clientId?:string) {
    return this.workflow.writable(examId, context, async (exam, manager) => {
      await this.assertDraftWritable(exam,context,clientId,manager)
      const extension = imageExtensions[file.mimetype]
      if (!extension) throw new BadRequestException('Formato de imagem não permitido.')
      assertUploadedFileSignature(file)
      const key = `reports/${examId}/images/${randomUUID()}.${extension}`
      await this.audit.external(
        context,
        {
          action: 'REPORT_IMAGE_UPLOADED',
          resourceType: 'exam',
          resourceId: examId,
          unitId: exam.unitId,
          metadata: {
            storageKey: key,
            sizeBytes: file.size,
            payloadHash: createHash('sha256').update(file.buffer).digest('hex'),
          },
        },
        () => this.storage.uploadImage(key, file.buffer, file.mimetype),
      )
      return { storageKey: key, url: await this.storage.signedImageUrl(key) }
    })
  }

  private summary(exam: ExamEntity) {
    return {
      id: exam.id,
      companyId: exam.companyId,
      unitId: exam.unitId,
      unit: exam.unit.name,
      patientName: exam.patientName,
      studyDescription: exam.studyDescription,
      performedAt: exam.performedAt,
      modality: exam.modality,
      workflowState: exam.workflowState,
      workflowVersion: exam.workflowVersion,
      archivedAt: exam.archivedAt,
    }
  }

  private async hydrate(examId: string, node: ReportNode): Promise<ReportNode> {
    const hydrated = { ...node }
    const key = node.attrs?.storageKey
    if (
      node.type === 'image' &&
      typeof key === 'string' &&
      key.startsWith(`reports/${examId}/images/`)
    ) {
      hydrated.attrs = { ...node.attrs, src: await this.storage.signedImageUrl(key) }
    }
    if (node.content)
      hydrated.content = await Promise.all(node.content.map((child) => this.hydrate(examId, child)))
    return hydrated
  }
}
