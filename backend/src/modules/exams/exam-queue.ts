import type { Repository } from 'typeorm'
import type { ExamEntity } from '../../database/entities/exam.entity'
import type { CompanyAccessContext } from '../companies/company-context.contracts'
import { comparativeReferenceSql } from '../patients/comparative-reference'

export type ManagedQueue = { scope: 'UNASSIGNED' | 'ASSIGNED'; physicianUserId?: string }

export const scopedExams = (exams: Repository<ExamEntity>, context: CompanyAccessContext) => {
  const query = exams.createQueryBuilder('exam')
    .where('exam.company_id = :companyId', { companyId: context.companyId })
  if (!context.allUnits) query.andWhere('exam.unit_id = ANY(:unitIds)', { unitIds: context.unitIds })
  return query
}

// The doctor's badge, personal queue and management view use the same definition of open work.
const active = `exam.archived_at IS NULL AND exam.workflow_state <> 'CANCELLED'
  AND NOT ${comparativeReferenceSql('exam')}`

const assigned = `exam.reporting_user_id IS NOT NULL AND (
  exam.workflow_state IN ('IN_PROGRESS','TYPED','REVIEW','PENDING','RECALLED') OR NOT EXISTS (
    SELECT 1 FROM exam_report_completions c WHERE c.id=(
      SELECT id FROM exam_report_completions latest WHERE latest.exam_id=exam.id ORDER BY latest.version DESC LIMIT 1
    ) AND (c.sent_at IS NOT NULL OR c.origin_unit_id IS NULL)
  )
)`

const available = `exam.reporting_user_id IS NULL
  AND exam.workflow_state IN ('TO_PREPARE','READY','TYPED','PENDING','RECALLED','IN_PROGRESS')
  AND NOT EXISTS (SELECT 1 FROM exam_report_completions c WHERE c.exam_id=exam.id)
  AND NOT EXISTS (SELECT 1 FROM exam_report_sessions s WHERE s.exam_id=exam.id AND s.expires_at>now())`

export const openQueue = (exams: Repository<ExamEntity>, context: CompanyAccessContext, queue?: ManagedQueue) => {
  const builder = scopedExams(exams, context).andWhere(active)
  if (!queue) return builder.andWhere(`((${assigned}) OR (${available}))`)
  if (queue.scope === 'UNASSIGNED') return builder.andWhere(available)
  builder.andWhere(assigned)
  if (queue.physicianUserId)
    builder.andWhere('exam.reporting_user_id = :physician', { physician: queue.physicianUserId })
  return builder
}
