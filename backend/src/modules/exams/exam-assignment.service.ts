import { ConflictException, Injectable, NotFoundException } from '@nestjs/common'
import { DataSource, type EntityManager } from 'typeorm'
import { ExamEntity } from '../../database/entities/exam.entity'
import type { CompanyAccessContext } from '../companies/company-context.contracts'
import { assertNotPriorExam } from '../exam-workflow/workflow-mutation-policy'
import { WorkflowStoreService } from '../exam-workflow/workflow-store.service'
import { registryAllowsState, type PhysicianRegistryProfile } from '../physicians/physician-registry.policy'
import { openQueue } from './exam-queue'

interface PhysicianUnit {
  userId: string
  name: string
  crm: string
  unitId: string
  uf: string | null
  profile: PhysicianRegistryProfile | null
}

export interface QueuePhysician {
  userId: string
  name: string
  crm: string
  unitIds: string[]
}

@Injectable()
export class ExamAssignmentService {
  constructor(private readonly db: DataSource, private readonly workflow: WorkflowStoreService) {}

  async physicians(context: CompanyAccessContext, manager: EntityManager = this.db.manager,
    target?: { userId: string; unitId: string }) {
    const rows = await manager.query<PhysicianUnit[]>(`
      SELECT p.user_id AS "userId", p.name, p.crm, p.registry_profile AS profile, h.id AS "unitId", h.uf
      FROM company_memberships m
      JOIN auth_users u ON u.id=m.user_id AND u.role='DOCTOR' AND u.status='ACTIVE'
      JOIN physicians p ON p.user_id=u.id
      JOIN access_roles r ON r.id=m.access_role_id AND r.active AND r.company_id=m.company_id
      JOIN hospital_units h ON h.company_id=m.company_id AND h.active
      WHERE m.company_id=$1 AND m.active AND 'sourad'=ANY(m.allowed_portals)
        AND ($2::uuid[] IS NULL OR h.id=ANY($2))
        AND ($3::uuid IS NULL OR u.id=$3) AND ($4::uuid IS NULL OR h.id=$4)
        AND (m.all_units OR EXISTS (SELECT 1 FROM company_membership_units mu
          WHERE mu.membership_id=m.id AND mu.unit_id=h.id AND mu.active))
        AND (SELECT count(DISTINCT rp.permission_code) FROM access_role_permissions rp
          WHERE rp.role_id=r.id AND rp.permission_code IN ('exams.view','reports.view','reports.edit','reports.finalize'))=4
      ORDER BY p.name, p.user_id
      ${target ? 'FOR SHARE OF u, p, m, r, h' : ''}`,
      [context.companyId, context.allUnits ? null : context.unitIds, target?.userId ?? null, target?.unitId ?? null])
    const doctors = new Map<string, QueuePhysician>()
    for (const { userId, name, crm, unitId, profile, uf } of rows) {
      if (!registryAllowsState(profile, uf)) continue
      const doctor = doctors.get(userId) ?? { userId, name, crm, unitIds: [] as string[] }
      doctor.unitIds.push(unitId)
      doctors.set(userId, doctor)
    }
    return [...doctors.values()]
  }

  assign(id: string, physicianUserId: string, expectedVersion: number, context: CompanyAccessContext) {
    this.workflow.permission(context, 'exams.assign')
    return this.workflow.run(id, expectedVersion, context, async (exam, manager) => {
      this.workflow.assertMutable(exam)
      assertNotPriorExam(exam)
      const available = await openQueue(manager.getRepository(ExamEntity), context, { scope: 'UNASSIGNED' })
        .andWhere('exam.id = :id', { id }).getExists()
      if (!available) throw new ConflictException('Este exame não está mais disponível para atribuição.')
      const [physician] = await this.physicians(context, manager, { userId: physicianUserId, unitId: exam.unitId })
      if (!physician) throw new NotFoundException('Médico sem acesso ativo para laudar nesta unidade.')

      // Reserve the work without starting an editing session or changing its preparation status.
      await manager.query(`UPDATE exams SET reporting_user_id=$2, report_assigned_by_user_id=$3,
        reporting_started_at=NULL WHERE id=$1`, [id, physician.userId, context.userId])
      const updated = await this.workflow.change(exam, exam.workflowState, 'EXAM_ASSIGNED',
        'Exame atribuído pela Gestão', context, manager, { physicianUserId: physician.userId })
      return { id, physicianUserId: physician.userId, workflowVersion: updated.workflowVersion }
    })
  }
}
