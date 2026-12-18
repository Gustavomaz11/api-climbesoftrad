import { Injectable } from '@nestjs/common'
import { DataSource } from 'typeorm'
import type { CompanyAccessContext } from '../companies/company-context.contracts'
import { ExamAccessService } from './exam-access.service'

export interface PriorStudy {
  id: string
  patientName: string
  birthDate: string
  unit: string
  modality: string
  studyDescription: string
  performedAt: Date
  sameUnit: boolean
}

// Match the exam as received. Patient IDs can differ between hospitals.
// Keep this expression in sync with the exams_prior_study_match index.
const fullName = (alias: 'e' | 'p') =>
  `lower(btrim(regexp_replace(${alias}.patient_name, '[[:space:]]+', ' ', 'g')))`

// One row per exam, regardless of how many DICOM series or instances it has.
// The same predicate drives both the queue count and the modal.
const candidates = `
  FROM exams e
  JOIN exams p ON p.company_id=e.company_id
    AND p.birth_date=e.birth_date AND ${fullName('p')}=${fullName('e')}
    AND p.performed_at<e.performed_at AND p.workflow_state<>'CANCELLED'
  JOIN hospital_units u ON u.id=p.unit_id AND u.company_id=p.company_id
  WHERE e.id=ANY($1::uuid[]) AND e.company_id=$2 AND ${fullName('e')}<>''
    AND ($3::uuid[] IS NULL OR (e.unit_id=ANY($3) AND p.unit_id=ANY($3)))
    AND EXISTS (
      SELECT 1 FROM dicom_studies s
      JOIN dicom_instances i ON i.study_id=s.id
      LEFT JOIN stored_objects o ON o.id=i.object_id AND o.company_id=s.company_id
        AND o.exam_id=s.exam_id AND o.status='STORED'
      WHERE s.exam_id=p.id AND s.company_id=p.company_id
      HAVING count(*)>0 AND count(o.id)=count(*)
    )`

const scope = (ids: string[], context: CompanyAccessContext) =>
  [ids, context.companyId, context.allUnits ? null : context.unitIds]

@Injectable()
export class PriorStudiesService {
  constructor(
    private readonly database: DataSource,
    private readonly access: ExamAccessService,
  ) {}

  async counts(ids: string[], context: CompanyAccessContext) {
    if (!ids.length || (context.portalKind === 'configuracoes' && !context.permissions.includes('exams.assign')) ||
      !context.permissions.includes('patients.view') || !context.permissions.includes('attachments.view'))
      return new Map<string, number>()

    const rows = await this.database.query<Array<{ id: string; count: number }>>(
      `SELECT e.id, count(*)::int AS count ${candidates} GROUP BY e.id`, scope(ids, context))
    return new Map(rows.map(row => [row.id, row.count]))
  }

  async list(examId: string, context: CompanyAccessContext) {
    const exam = await this.access.require(examId, context)
    const items = await this.database.query<PriorStudy[]>(`
      SELECT p.id, p.patient_name AS "patientName", p.birth_date::text AS "birthDate",
        u.name AS unit, p.modality, p.study_description AS "studyDescription",
        p.performed_at AS "performedAt", (p.unit_id=e.unit_id) AS "sameUnit"
      ${candidates}
      ORDER BY "sameUnit" DESC, p.performed_at DESC, p.id`, scope([examId], context))
    return {
      current: { patientName: exam.patientName, birthDate: exam.birthDate, unit: exam.unit.name },
      items,
    }
  }
}
