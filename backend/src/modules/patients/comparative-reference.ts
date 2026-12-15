import type { EntityManager } from 'typeorm'

// Only the study on the reference side of an active link is consultation-only.
export const comparativeReferenceSql = (examAlias: string) =>
  `EXISTS (SELECT 1 FROM exam_comparatives ref JOIN exams source ON source.id=ref.exam_id
    WHERE ref.comparative_exam_id=${examAlias}.id AND ref.active AND source.patient_id=${examAlias}.patient_id)`

export async function isComparativeReference(id: string, manager: EntityManager) {
  const [row] = await manager.query<Array<{ prior: boolean }>>(`SELECT ${comparativeReferenceSql('target')} AS prior FROM exams target WHERE target.id=$1`, [id])
  return row?.prior === true
}
