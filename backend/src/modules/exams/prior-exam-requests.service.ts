import { ConflictException, ForbiddenException, Injectable } from '@nestjs/common'
import { IsOptional, IsString, IsUUID, MaxLength } from 'class-validator'
import { DataSource, type EntityManager } from 'typeorm'
import type { ExamEntity } from '../../database/entities/exam.entity'
import type { CompanyAccessContext } from '../companies/company-context.contracts'
import { OperationalAuditService } from '../companies/operational-audit.service'
import { isExamOperationallyWritable } from '../exam-workflow/workflow-mutation-policy'
import { WorkflowStoreService } from '../exam-workflow/workflow-store.service'

export class RequestPriorExamsDto {
  @IsUUID() requestId: string
  @IsOptional() @IsString() @MaxLength(1000) observation?: string
}

const canRequest = (context: CompanyAccessContext) =>
  (context.role === 'DOCTOR' || context.role === 'ADMIN') && context.permissions.includes('comparatives.manage')

@Injectable()
export class PriorExamRequestsService {
  constructor(private readonly db: DataSource, private readonly workflow: WorkflowStoreService,
    private readonly audit: OperationalAuditService) {}

  private async origins(ids: string[], manager: EntityManager) {
    const rows = await manager.query<Array<{ exam_id: string; intake_id: string }>>(`
      SELECT i.exam_id, (array_agg(i.id))[1] AS intake_id
      FROM hospital_intakes i JOIN exams e ON e.id=i.exam_id
        AND e.company_id=i.recipient_company_id AND e.unit_id=i.recipient_unit_id
      WHERE i.exam_id=ANY($1::uuid[]) AND (i.status='SUBMITTED' OR i.submitted_at IS NOT NULL)
      GROUP BY i.exam_id HAVING COUNT(*)=1`, [ids])
    return new Map(rows.map(row => [row.exam_id, row.intake_id]))
  }

  async eligibleExams(exams: ExamEntity[], context: CompanyAccessContext) {
    if (!canRequest(context)) return new Set<string>()
    const ids = exams.filter(exam => !exam.isPriorExam && isExamOperationallyWritable(exam)).map(exam => exam.id)
    return ids.length ? new Set((await this.origins(ids, this.db.manager)).keys()) : new Set<string>()
  }

  async create(examId: string, dto: RequestPriorExamsDto, context: CompanyAccessContext) {
    if (!canRequest(context)) throw new ForbiddenException('Somente médicos e administradores autorizados podem solicitar exames anteriores.')
    return this.workflow.writable(examId, context, async (exam, manager) => {
      const intakeId = (await this.origins([exam.id], manager)).get(exam.id)
      if (!intakeId) throw new ConflictException('Não foi possível identificar um envio único do hospital para este exame.')
      const observation = dto.observation?.trim() ?? ''
      const params = [dto.requestId, intakeId, context.userId, observation]
      const inserted = await manager.query<Array<{ id: string }>>(`INSERT INTO hospital_prior_exam_requests
        (id, intake_id, requested_by_user_id, observation) VALUES ($1,$2,$3,$4)
        ON CONFLICT (id) DO NOTHING RETURNING id`, params)
      if (inserted.length) {
        await this.audit.record(context, { action: 'PRIOR_EXAMS_REQUESTED', resourceType: 'exam', resourceId: exam.id,
          unitId: exam.unitId, metadata: { intakeId, requestId: dto.requestId } }, manager)
      } else {
        const previous = await manager.query<Array<{ id: string }>>(`SELECT id FROM hospital_prior_exam_requests
          WHERE id=$1 AND intake_id=$2 AND requested_by_user_id=$3 AND observation=$4`, params)
        if (!previous.length) throw new ConflictException('Esta solicitação já foi enviada com outros dados.')
      }
      return { id: dto.requestId }
    })
  }
}
