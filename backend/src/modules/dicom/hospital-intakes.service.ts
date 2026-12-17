import { ConflictException, Injectable } from '@nestjs/common'
import { DataSource } from 'typeorm'
import { HospitalIntakeEntity } from '../../database/entities/hospital-intake.entity'
import { UploadSessionEntity } from '../../database/entities/upload-session.entity'
import { DicomStudyEntity } from '../../database/entities/dicom-study.entity'
import { CompanyScopeService } from '../companies/company-scope.service'
import { OperationalAuditService } from '../companies/operational-audit.service'
import type { CompanyAccessContext } from '../companies/company-context.contracts'
import { HospitalReferralPublisher } from './hospital-referral-publisher.service'
import { HospitalReferralRoutesService } from './hospital-referral-routes.service'
import { HospitalIntakeAccessService, assertHospitalDraft } from './hospital-intake-access.service'
import { HospitalReviewAttachmentsService } from './hospital-review-attachments.service'
import type { SaveHospitalIntakeDto, SubmitHospitalIntakeDto } from './hospital-intake.dto'
import type { WorkflowState } from '../exam-workflow/workflow.contracts'
import { HospitalReceiptService } from './hospital-receipt.service'

const pendingPriorRequests = `(SELECT count(*)::int FROM hospital_prior_exam_requests p
  WHERE p.intake_id=intake.id AND NOT EXISTS (
    SELECT 1 FROM exam_attachments a JOIN stored_objects o ON o.id=a.object_id
    WHERE a.prior_exam_request_id=p.id AND o.hospital_intake_id=p.intake_id
      AND a.superseded_at IS NULL AND a.validation_status='APPROVED' AND o.status='STORED'))`

@Injectable()
export class HospitalIntakesService {
  constructor(private readonly database: DataSource, private readonly scope: CompanyScopeService,
    private readonly publisher: HospitalReferralPublisher, private readonly audit: OperationalAuditService,
    private readonly routes: HospitalReferralRoutesService, private readonly receipt: HospitalReceiptService,
    private readonly access: HospitalIntakeAccessService, private readonly attachments: HospitalReviewAttachmentsService) {}

  async manualDelivery(unitId: string, deliveryId: string, context: CompanyAccessContext) {
    await this.scope.requireUnit(unitId, context)
    return this.receipt.manualDelivery(context.companyId, unitId, context.userId, deliveryId)
  }
  private async reportProgress(rows: HospitalIntakeEntity[], context: CompanyAccessContext) {
    const ids = rows.filter(row => row.status === 'SUBMITTED' && row.examId).map(row => row.id)
    if (!ids.length) return new Map<string, never>()
    // Only the submitted referral may expose the recipient's progress to its sending unit.
    const progress = await this.database.query<Array<{
      intakeId: string; workflowState: WorkflowState; physicianName: string | null; startedAt: Date | null
      deliveredAt: Date | null; resultId: string | null; version: number | null
    }>>(`SELECT i.id AS "intakeId", e.workflow_state AS "workflowState",
        COALESCE(u.full_name, CASE WHEN e.workflow_state IN ('SIGNED','RESIGNED','REVALIDATED')
          THEN delivered.physician END) AS "physicianName",
        e.reporting_started_at AS "startedAt", delivered.sent_at AS "deliveredAt", delivered.version,
        CASE WHEN $5::boolean THEN delivered.id END AS "resultId"
      FROM hospital_intakes i
      JOIN exams e ON e.id=i.exam_id AND e.company_id=i.recipient_company_id AND e.unit_id=i.recipient_unit_id
      LEFT JOIN auth_users u ON u.id=e.reporting_user_id AND u.role='DOCTOR'
      LEFT JOIN LATERAL (
        SELECT c.id, c.sent_at, c.version, c.snapshot->'physician'->>'name' AS physician
        FROM exam_report_completions c WHERE c.exam_id=e.id AND c.company_id=e.company_id AND c.unit_id=e.unit_id
          AND c.origin_company_id=i.company_id AND c.origin_unit_id=i.unit_id AND c.sent_at IS NOT NULL
        ORDER BY c.version DESC LIMIT 1
      ) delivered ON TRUE
      WHERE i.id=ANY($1::uuid[]) AND i.status='SUBMITTED' AND i.company_id=$2
        AND ($3::boolean OR i.unit_id=ANY($4::uuid[]))`,
      [ids, context.companyId, context.allUnits, context.unitIds, context.permissions.includes('hospital.results.view')])
    return new Map(progress.map(({ intakeId, ...report }) => [intakeId, report]))
  }

  async list(context: CompanyAccessContext) {
    const query = this.database.getRepository(HospitalIntakeEntity).createQueryBuilder('intake')
      .leftJoin('hospital_prior_exam_requests', 'request', `request.id = (
        SELECT r.id FROM hospital_prior_exam_requests r WHERE r.intake_id=intake.id
        ORDER BY r.requested_at DESC, r.id DESC LIMIT 1)`)
      .addSelect('request.requested_at', 'prior_requested_at')
      .addSelect(pendingPriorRequests, 'pending_requests')
      .where('intake.company_id=:companyId', { companyId: context.companyId })
      .orderBy('pending_requests', 'DESC')
      .addOrderBy('GREATEST(intake.updated_at, request.requested_at)', 'DESC')
      .addOrderBy('intake.id', 'ASC').limit(200)
    if (!context.allUnits) query.andWhere('intake.unit_id=ANY(:unitIds)', { unitIds: context.unitIds })
    const { entities: rows, raw } = await query.getRawAndEntities<{ intake_id: string; prior_requested_at: Date | null; pending_requests: number }>()
    if (!rows.length) return []
    const requests = new Map(raw.map(row => [row.intake_id, row.prior_requested_at
      ? { intakeId: row.intake_id, requestedAt: row.prior_requested_at, pendingCount: row.pending_requests } : null]))
    const counts = await this.database.getRepository(UploadSessionEntity).createQueryBuilder('u')
      .select('u.intake_id', 'id').addSelect('COUNT(DISTINCT u.sha256)::int', 'count')
      .where('u.intake_id IN (:...ids)', { ids: rows.map(row => row.id) }).groupBy('u.intake_id')
      .getRawMany<{ id: string; count: number }>()
    const [destinations, receipts, reports] = await Promise.all([
      this.routes.destinations(context), this.receipt.states(rows), this.reportProgress(rows, context),
    ])
    return rows.map(row => ({ ...row, status: receipts.get(row.id)?.receiving ? 'RECEIVING' : row.status, receipt: receipts.get(row.id), destination: destinations.find(destination => destination.unitId === row.unitId) ?? null,
      report: reports.get(row.id) ?? null,
      priorExamRequest: requests.get(row.id) ?? null,
      files: [], fileCount: counts.find(count => count.id === row.id)?.count ?? 0 }))
  }

  async priorExamRequests(id: string, context: CompanyAccessContext) {
    const intake = await this.access.require(id, context)
    return this.database.query<Array<{ id: string; requestedAt: Date; physicianName: string; observation: string;
      files: Array<{ id: string; name: string; contentType: string; sizeBytes: number; sent: boolean }> }>>(`
      SELECT r.id, r.requested_at AS "requestedAt", u.full_name AS "physicianName", r.observation,
        COALESCE((SELECT json_agg(json_build_object('id', o.id, 'name', o.original_name, 'contentType', o.content_type, 'sizeBytes', o.size_bytes, 'sent', true)
          ORDER BY o.created_at, o.id) FROM exam_attachments a JOIN stored_objects o ON o.id=a.object_id
          WHERE a.prior_exam_request_id=r.id AND o.hospital_intake_id=r.intake_id
          AND a.superseded_at IS NULL AND a.validation_status='APPROVED' AND o.status='STORED'), '[]'::json) AS files
      FROM hospital_prior_exam_requests r JOIN auth_users u ON u.id=r.requested_by_user_id
      WHERE r.intake_id=$1 ORDER BY r.requested_at DESC, r.id DESC`, [intake.id])
  }
  async get(id: string, context: CompanyAccessContext) {
    const row = await this.access.require(id, context)
    await this.receipt.assertReady(row)
    const [destinations, reports] = await Promise.all([this.routes.destinations(context), this.reportProgress([row], context)])
    const [priorExamRequest] = await this.database.query<Array<{ intakeId: string; requestedAt: Date; pendingCount: number }>>(`
      SELECT intake.id AS "intakeId", r.requested_at AS "requestedAt", ${pendingPriorRequests} AS "pendingCount"
      FROM hospital_intakes intake JOIN hospital_prior_exam_requests r ON r.intake_id=intake.id
      WHERE intake.id=$1 ORDER BY r.requested_at DESC, r.id DESC LIMIT 1`, [row.id])
    return { ...await this.present(row), attachments: await this.attachments.list(row.id),
      report: reports.get(row.id) ?? null, priorExamRequest: priorExamRequest ?? null,
      destination: destinations.find(destination => destination.unitId === row.unitId) ?? null }
  }
  async save(id: string, dto: SaveHospitalIntakeDto, context: CompanyAccessContext) {
    return this.database.transaction(async manager => {
      const row = await this.access.lock(id, context, manager)
      await this.receipt.assertReady(row, manager)
      assertHospitalDraft(row, dto.expectedVersion)
      if (row.examId) throw new ConflictException('O estudo já foi enviado. Correções cadastrais devem ser feitas pela equipe SouRad.')
      row.fields = { ...row.fields, ...dto.fields }
      row.version++
      await manager.save(row)
      return row
    })
  }
  async submit(id: string, dto: SubmitHospitalIntakeDto, context: CompanyAccessContext) {
    return this.database.transaction(async manager => {
      const row = await this.access.lock(id, context, manager)
      if (row.status === 'SUBMITTED') return { id: row.id, examId: row.examId, status: row.status }
      await this.receipt.assertReady(row, manager)
      assertHospitalDraft(row, dto.expectedVersion)
      if (row.examId && JSON.stringify(Object.entries(row.submittedFields ?? {}).sort()) !== JSON.stringify(Object.entries(dto.fields).sort()))
        throw new ConflictException('O estudo já foi enviado. Preserve os dados conferidos ao enviar imagens complementares; correções devem ser feitas na SouRad.')
      if (!(await this.scope.requireUnit(row.unitId, context)).active) throw new ConflictException('Unidade inativa.')
      const route = await this.routes.require(row, manager)
      row.recipientCompanyId = route.recipientCompanyId
      row.recipientUnitId = route.recipientUnitId
      const uploads = await manager.getRepository(UploadSessionEntity).find({ where: { intakeId: row.id, status: 'AWAITING_REVIEW' }, order: { createdAt: 'ASC' } })
      if (!uploads.length) throw new ConflictException('Aguarde a validação das imagens antes de enviar.')
      for (const upload of uploads) {
        row.examId = await this.publisher.publish(upload, row, route, dto.fields, context, manager)
      }
      await this.attachments.publish(row, row.examId!, route, context, manager)
      // Completion means the hospital explicitly finished this delivery; later arrivals reopen it.
      await manager.getRepository(DicomStudyEntity).update({ companyId: route.recipientCompanyId, unitId: route.recipientUnitId, studyUid: row.studyUid },
        { completedAt: new Date(), completionReason: 'Envio confirmado pelo hospital' })
      row.fields = dto.fields
      row.submittedFields = dto.fields
      row.status = 'SUBMITTED'
      row.version++
      row.submittedAt = new Date()
      row.submittedByUserId = context.userId
      await manager.save(row)
      await this.audit.record(context, { action: 'HOSPITAL_STUDY_SUBMITTED', resourceType: 'hospital-intake',
        resourceId: row.id, unitId: row.unitId, metadata: { examId: row.examId, instances: uploads.length, recipientCompanyId: route.recipientCompanyId, recipientUnitId: route.recipientUnitId } }, manager)
      return { id: row.id, examId: row.examId, status: row.status }
    })
  }
  private async present(row: HospitalIntakeEntity) {
    const repository = this.database.getRepository(UploadSessionEntity)
    const files = await repository.find({
      where: { intakeId: row.id }, select: { id: true, name: true, status: true, sizeBytes: true, validationReason: true, createdAt: true }, order: { createdAt: 'ASC' },
      take: 200,
    })
    const count = await repository.createQueryBuilder('u').select('COUNT(DISTINCT u.sha256)::int', 'count')
      .where('u.intake_id=:id', { id: row.id }).getRawOne<{ count: number }>()
    return { ...row, files, fileCount: count?.count ?? 0 }
  }
}
