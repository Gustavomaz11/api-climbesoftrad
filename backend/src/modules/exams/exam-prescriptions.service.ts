import {
  BadRequestException,
  ConflictException,
  Injectable,
  PayloadTooLargeException,
} from '@nestjs/common'
import { createHash, randomUUID } from 'node:crypto'
import type { ExamEntity } from '../../database/entities/exam.entity'
import type { PhysicianSignatureImage } from '../physicians/physician-signature.contract'
import type { CompanyAccessContext } from '../companies/company-context.contracts'
import type { DocumentPresentation } from '../companies/company-presentation'
import { CompanyPresentationService } from '../companies/company-presentation.service'
import { OperationalAuditService } from '../companies/operational-audit.service'
import type { PrintExamPrescriptionDto, SaveExamPrescriptionDto, SignExamPrescriptionDto } from './dto/save-exam-prescription.dto'
import { requireDocumentSigner } from './document-signer'
import { ExamAccessService } from './exam-access.service'
import { R2ObjectStorage } from './r2-object-storage.service'
import { completedContent } from './completed-report-document'
import { hasReportContent } from './report-lifecycle.contracts'
import { assertUploadedFileSignature } from './uploaded-file-security'
import { WorkflowStoreService } from '../exam-workflow/workflow-store.service'
import { assertNotPriorExam } from '../exam-workflow/workflow-mutation-policy'
import { PrescriptionProtocolsService } from '../contrast-protocols/prescription-protocols.service'
import type { PrescriptionProtocolSnapshot } from '../../database/entities/prescription-protocol-selection.entity'

export interface PrescriptionNode {
  type?: unknown
  attrs?: Record<string, unknown>
  content?: PrescriptionNode[]
  [key: string]: unknown
}

export interface PrescriptionSignature {
  // Earlier signatures recorded the physician's identity without a signature image.
  image?: PhysicianSignatureImage
  userId: string
  name: string
  specialty: string
  crm: string
  signedAt: string
}

interface StoredPrescription {
  version: 1
  examId: string
  content: PrescriptionNode
  updatedAt: string
  updatedByUserId: string
  signature: PrescriptionSignature | null
  presentation?: DocumentPresentation
  protocolSource?: PrescriptionProtocolSnapshot & { selectionId: string }
}

const initialContent: PrescriptionNode = { type: 'doc', content: [{ type: 'paragraph' }] }
const prescriptionKey = (id: string) => `prescriptions/${id}/prescription.json`
const blankPresentation: DocumentPresentation = {
  headerText: '',
  footerText: '',
  signatureText: '',
}
const imageExtensions: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
}

@Injectable()
export class ExamPrescriptionsService {
  constructor(
    private readonly objects: R2ObjectStorage,
    private readonly access: ExamAccessService,
    private readonly audit: OperationalAuditService,
    private readonly presentation: CompanyPresentationService,
    private readonly protocols: PrescriptionProtocolsService,
    private readonly workflow: WorkflowStoreService,
  ) {}

  async get(examId: string, context: CompanyAccessContext) {
    const exam = await this.access.require(examId, context)
    const prescription = await this.readStored(examId)
    const current = (
      await this.presentation.current(context.companyId, exam.unitId, context.userId)
    ).effective
    if (!prescription)
      return {
        exam: this.summary(exam),
        content: initialContent,
        updatedAt: null,
        signature: null,
        presentation: current,
      }
    return {
      exam: this.summary(exam),
      content: await this.hydrate(examId, prescription.content),
      updatedAt: prescription.updatedAt,
      signature: prescription.signature,
      presentation: prescription.signature
        ? (prescription.presentation ?? blankPresentation)
        : current,
      protocolSource: prescription.protocolSource ?? null,
    }
  }

  private async readStored(examId: string) {
    const body = await this.objects.readText(prescriptionKey(examId))
    if (body === null) return null
    let saved: StoredPrescription
    try {
      saved = JSON.parse(body) as StoredPrescription
    } catch {
      throw new ConflictException('Não foi possível conferir a prescrição deste exame.')
    }
    if (saved?.examId !== examId || saved.version !== 1)
      throw new ConflictException('A prescrição não corresponde a este exame.')
    if (saved.signature && (!saved.signature.userId || saved.signature.userId !== saved.updatedByUserId || !saved.signature.signedAt))
      throw new ConflictException('Confira a assinatura da prescrição antes do envio.')
    return saved
  }

  async recordPrint(examId: string, dto: PrintExamPrescriptionDto, context: CompanyAccessContext) {
    const exam = await this.access.require(examId, context)
    const prescription = await this.readStored(examId)
    const signature = prescription?.signature
    if (!prescription || dto.signatureId !== signature?.image?.id || dto.signedAt !== signature?.signedAt)
      throw new ConflictException('A prescrição foi atualizada. Confira a assinatura antes de imprimir.')
    await this.audit.record(context, {
      action: 'PRESCRIPTION_PRINT_REQUESTED', resourceType: 'exam', resourceId: examId, unitId: exam.unitId,
      metadata: { updatedAt: prescription.updatedAt, signatureId: signature?.image?.id ?? null, signedAt: signature?.signedAt ?? null },
    })
    return { recorded: true }
  }

  async forHospitalDelivery(examId: string) {
    const saved = await this.readStored(examId)
    if (!saved || !hasReportContent(saved.content)) return { prescription: null, unsigned: false }
    if (!saved.signature?.image) return { prescription: null, unsigned: true }
    return {
      unsigned: false,
      prescription: {
        content: completedContent(saved.content, examId, 'prescriptions'),
        signature: saved.signature,
        presentation: saved.presentation ?? blankPresentation,
        updatedAt: saved.updatedAt,
      },
    }
  }

  async save(examId: string, dto: SaveExamPrescriptionDto, context: CompanyAccessContext) {
    return this.workflow.writable(examId, context, (exam) =>
      this.write(exam, dto.content, context, null, undefined, undefined, dto.protocolSelectionId),
    )
  }

  async sign(examId: string, dto: SignExamPrescriptionDto, context: CompanyAccessContext) {
    return this.workflow.writable(examId, context, async (exam, manager) => {
      const physician = await requireDocumentSigner(manager, context, exam.unitId, dto.signatureId)
      const signature: PrescriptionSignature = {
        userId: context.userId,
        name: physician.name,
        specialty: physician.specialty,
        crm: physician.crm,
        image: physician.image,
        signedAt: new Date().toISOString(),
      }
      const presentation = (
        await this.presentation.current(context.companyId, exam.unitId, context.userId)
      ).effective
      return this.write(
        exam,
        completedContent(dto.content, exam.id, 'prescriptions'),
        context,
        signature,
        presentation,
        signature.signedAt,
        dto.protocolSelectionId,
      )
    })
  }

  async uploadImage(examId: string, file: Express.Multer.File, context: CompanyAccessContext) {
    return this.workflow.writable(examId, context, async (exam) => {
      assertNotPriorExam(exam)
      const extension = imageExtensions[file.mimetype]
      if (!extension) throw new BadRequestException('Formato de imagem não permitido.')
      assertUploadedFileSignature(file)
      const key = `prescriptions/${examId}/images/${randomUUID()}.${extension}`
      await this.audit.external(
        context,
        {
          action: 'PRESCRIPTION_IMAGE_UPLOADED',
          resourceType: 'exam',
          resourceId: examId,
          unitId: exam.unitId,
          metadata: {
            storageKey: key,
            sizeBytes: file.size,
            payloadHash: createHash('sha256').update(file.buffer).digest('hex'),
          },
        },
        () =>
          this.objects.put(key, {
            body: file.buffer,
            contentType: file.mimetype,
            cacheControl: 'private, max-age=3600',
          }),
      )
      return { storageKey: key, url: await this.objects.signedGetUrl(key) }
    })
  }

  private async write(
    exam: ExamEntity,
    content: Record<string, unknown>,
    context: CompanyAccessContext,
    signature: PrescriptionSignature | null,
    presentation?: DocumentPresentation,
    timestamp = new Date().toISOString(),
    protocolSelectionId?: string,
  ) {
    assertNotPriorExam(exam)
    const serialized = JSON.stringify(content)
    if (Buffer.byteLength(serialized, 'utf8') > 2_000_000)
      throw new PayloadTooLargeException('Prescrição excede o limite permitido.')
    const prescription: StoredPrescription = {
      version: 1,
      examId: exam.id,
      content,
      signature,
      presentation,
      updatedAt: timestamp,
      updatedByUserId: context.userId,
      protocolSource: protocolSelectionId
        ? await this.protocols.snapshot(protocolSelectionId, exam.id, context)
        : undefined,
    }
    await this.audit.external(
      context,
      {
        action: signature ? 'PRESCRIPTION_SIGNED' : 'PRESCRIPTION_SAVED',
        resourceType: 'exam',
        resourceId: exam.id,
        unitId: exam.unitId,
        metadata: {
          storageKey: prescriptionKey(exam.id),
          ...(signature?.image && { signatureId: signature.image.id, signatureSha256: signature.image.sha256 }),
          payloadHash: createHash('sha256').update(JSON.stringify(prescription)).digest('hex'),
          contentHash: createHash('sha256').update(serialized).digest('hex'),
        },
      },
      () =>
        this.objects.put(prescriptionKey(exam.id), {
          body: JSON.stringify(prescription),
          contentType: 'application/json; charset=utf-8',
          cacheControl: 'no-store',
        }),
    )
    return { updatedAt: timestamp, signature, presentation }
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
      archivedAt: exam.archivedAt,
    }
  }

  private async hydrate(examId: string, node: PrescriptionNode): Promise<PrescriptionNode> {
    const hydrated = { ...node }
    const key = node.attrs?.storageKey
    if (
      node.type === 'image' &&
      typeof key === 'string' &&
      key.startsWith(`prescriptions/${examId}/images/`)
    ) {
      hydrated.attrs = { ...node.attrs, src: await this.objects.signedGetUrl(key) }
    }
    if (node.content)
      hydrated.content = await Promise.all(node.content.map((child) => this.hydrate(examId, child)))
    return hydrated
  }
}
