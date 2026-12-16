import { BadRequestException } from '@nestjs/common'
import type { ReportNode } from './exam-reports.service'
import type { R2ExamReportStorage } from './r2-exam-report-storage.service'

// Preserve report formatting, but never snapshot expiring URLs or external images.
export const completedContent = (content: ReportNode, examId: string, folder: 'reports' | 'prescriptions' = 'reports'): ReportNode => {
  let nodes = 0, hasText = false, hasImage = false
  const label = folder === 'reports' ? 'do laudo' : 'da prescrição'
  const imageKey = new RegExp(`^${folder}/${examId}/images/[a-f0-9-]+\\.(png|jpg|gif|webp)$`)
  const visit = (node: ReportNode, depth: number): ReportNode => {
    if (++nodes > 20000 || depth > 50 || !node || typeof node !== 'object')
      throw new BadRequestException(`Estrutura ${label} inválida.`)
    if (typeof node.text === 'string' && node.text.trim()) hasText = true
    const result = { ...node }
    if (node.type === 'image') {
      const key = node.attrs?.storageKey
      if (typeof key !== 'string' || !imageKey.test(key))
        throw new BadRequestException(folder === 'reports'
          ? 'Utilize somente imagens anexadas a este laudo.'
          : 'Utilize somente imagens anexadas a esta prescrição.')
      hasImage = true
      result.attrs = { ...node.attrs }
      delete result.attrs.src
    }
    if (node.content) {
      if (!Array.isArray(node.content)) throw new BadRequestException(`Estrutura ${label} inválida.`)
      result.content = node.content.map(child => visit(child, depth + 1))
    }
    return result
  }
  const result = visit(content, 0)
  if (content.type !== 'doc' || (!hasText && !(folder === 'prescriptions' && hasImage)))
    throw new BadRequestException(`Preencha o texto ${label} antes de finalizar.`)
  return result
}

export const hydrateCompletedContent = async (node: ReportNode, storage: R2ExamReportStorage): Promise<ReportNode> => ({
  ...node,
  ...(node.type === 'image' ? { attrs: { ...node.attrs, src: await storage.signedImageUrl(String(node.attrs!.storageKey)) } } : {}),
  ...(node.content ? { content: await Promise.all(node.content.map(child => hydrateCompletedContent(child, storage))) } : {}),
})
