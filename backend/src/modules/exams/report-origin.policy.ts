import { ConflictException } from '@nestjs/common'
import type { ExamEntity } from '../../database/entities/exam.entity'
import type { EntityManager } from 'typeorm'

export const assertHospitalOriginReceived = async (id: string, manager: EntityManager) => {
  const [result] = await manager.query<Array<{ pending: boolean }>>(`SELECT EXISTS (
    SELECT 1 FROM hospital_intakes i LEFT JOIN upload_sessions u ON u.intake_id=i.id LEFT JOIN dicom_sources s ON s.id=u.source_id
    WHERE i.exam_id=$1 AND (i.status<>'SUBMITTED' OR COALESCE((s.diagnostics->>'pending')::int,0)>0 OR COALESCE((s.diagnostics->>'failed')::int,0)>0)
  ) AS pending`, [id])
  if (result?.pending) throw new ConflictException('O hospital possui arquivos em recebimento ou aguardando conferência.')
}

function submittedOrigins(exam: ExamEntity, manager: EntityManager) {
  return manager.query<Array<{ company_id: string; unit_id: string; name: string | null }>>(
    `SELECT DISTINCT i.company_id, i.unit_id, u.name
     FROM hospital_intakes i
     LEFT JOIN hospital_units u ON u.id=i.unit_id AND u.company_id=i.company_id AND u.active
       AND i.recipient_company_id=$2 AND i.recipient_unit_id=$3
     WHERE i.exam_id=$1 AND i.status='SUBMITTED'`, [exam.id, exam.companyId, exam.unitId])
}

// Opening a draft does not require the hospital to have finished sending all images.
export async function reportOriginName(exam: ExamEntity, manager: EntityManager) {
  const origins = await submittedOrigins(exam, manager)
  return origins.length === 1 ? origins[0]!.name : null
}

export async function hospitalReportOrigin(exam: ExamEntity, manager: EntityManager) {
  await assertHospitalOriginReceived(exam.id, manager)
  const origins = await submittedOrigins(exam, manager)
  if (origins.length > 1) throw new ConflictException('Mais de um hospital de origem. Confira os vínculos do exame.')
  const origin = origins[0]
  if (origin && !origin.name) throw new ConflictException('Confira a unidade de origem e o destinatário do exame.')
  return origin ?? null
}
