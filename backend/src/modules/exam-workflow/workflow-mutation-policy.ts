import { ConflictException } from '@nestjs/common'
import type { ExamEntity } from '../../database/entities/exam.entity'

export const isExamOperationallyWritable = (
  exam: Pick<ExamEntity, 'workflowState' | 'archivedAt'>,
) => !exam.archivedAt && !['CANCELLED','SIGNED','RESIGNED','REVIEW','REVALIDATED'].includes(exam.workflowState)

export const assertNotPriorExam = (exam: Pick<ExamEntity, 'isPriorExam'>) => {
  if (exam.isPriorExam) throw new ConflictException('Exame anterior vinculado para consulta. O laudo pertence ao exame atual.')
}

export const assertExamOperationallyWritable = (exam: Pick<ExamEntity, 'workflowState' | 'archivedAt'>) => {
  if (!isExamOperationallyWritable(exam))
    throw new ConflictException('Exame cancelado, assinado ou arquivado: ação indisponível.')
}
