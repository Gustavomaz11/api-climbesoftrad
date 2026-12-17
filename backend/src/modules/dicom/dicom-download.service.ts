import {
  Injectable,
  NotFoundException,
  UnauthorizedException,
  ForbiddenException,
} from '@nestjs/common'
import { DataSource, In } from 'typeorm'
import { randomBytes } from 'node:crypto'
import type { Response } from 'express'
import { DicomViewerGrantEntity } from '../../database/entities/dicom-viewer-grant.entity'
import { DicomStudyEntity } from '../../database/entities/dicom-study.entity'
import { ExamAccessService } from '../exams/exam-access.service'
import { UploadLiveContextService } from '../document-uploads/upload-live-context.service'
import { R2MultipartStorage } from '../file-validation/r2-multipart-storage.service'
import { OperationalAuditService } from '../companies/operational-audit.service'
import type { CompanyAccessContext } from '../companies/company-context.contracts'
import { dicomTokenHash } from './dicom-sources.service'
import { DicomViewerGrantsService } from './dicom-viewer-grants.service'
import { HospitalDicomAccessService } from './hospital-dicom-access.service'
import type { DicomUploadMetadata } from './dicom-ingestion.service'
import { streamDicomZip, type DicomZipFile } from './stream-dicom-zip'
@Injectable()
export class DicomDownloadService {
  constructor(
    private readonly database: DataSource,
    private readonly access: ExamAccessService,
    private readonly live: UploadLiveContextService,
    private readonly storage: R2MultipartStorage,
    private readonly audit: OperationalAuditService,
    private readonly grants: DicomViewerGrantsService,
    private readonly hospital: HospitalDicomAccessService,
  ) {}
  async ticket(examId: string, context: CompanyAccessContext) {
    const exam = await this.access.require(examId, context)
    const studies = await this.database
      .getRepository(DicomStudyEntity)
      .findBy({ examId, companyId: context.companyId })
    if (!studies.length) throw new NotFoundException('Sem imagens para baixar.')
    return this.issue(context, { resourceType: 'exam', resourceId: examId, unitId: exam.unitId },
      { studyIds: studies.map(study => study.id) })
  }
  async hospitalTicket(intakeId: string, context: CompanyAccessContext) {
    const { intake, files } = await this.hospital.require(intakeId, context)
    return this.issue(context, { resourceType: 'hospital-intake', resourceId: intakeId, unitId: intake.unitId },
      { studyIds: [], intakeId, uploadIds: files.map(file => file.id) })
  }
  private async issue(context: CompanyAccessContext, resource: { resourceType: string; resourceId: string; unitId: string },
    scope: { studyIds: string[]; intakeId?: string; uploadIds?: string[] }) {
    const token = randomBytes(32).toString('base64url')
    await this.database.transaction(async (manager) => {
      await manager.getRepository(DicomViewerGrantEntity).save({
        tokenHash: dicomTokenHash(token),
        purpose: 'DOWNLOAD',
        context,
        ...scope,
        expiresAt: new Date(Date.now() + 5 * 60000),
      })
      await this.audit.record(
        context,
        {
          action: 'DICOM_DOWNLOAD_REQUESTED',
          ...resource,
        },
        manager,
      )
    })
    const path = `/dicom-download/${token}`
    return { path, url: this.grants.publicRoot + path, expiresIn: 300 }
  }
  async deliver(token: string, response: Response) {
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw new UnauthorizedException()
    const grant = await this.database
      .getRepository(DicomViewerGrantEntity)
      .findOneBy({ tokenHash: dicomTokenHash(token) })
    if (!grant || grant.expiresAt <= new Date())
      throw new UnauthorizedException('Download expirou. Solicite novamente.')
    if (grant.purpose === 'VIEWER' || (grant.intakeId && grant.purpose !== 'DOWNLOAD'))
      throw new ForbiddenException('Solicite o download no exame.')
    const context = await this.live.user(grant.context)
    if (grant.intakeId) {
      const { intake, files } = await this.hospital.require(grant.intakeId, context, grant.uploadIds)
      const entries = files.map(file => {
        const { tags } = file.payload.metadata as DicomUploadMetadata
        return { studyUid: tags.studyUid, seriesUid: tags.seriesUid, instanceUid: tags.instanceUid,
          storageKey: file.storageKey, sizeBytes: file.sizeBytes, sha256: file.sha256 }
      })
      const patientName = intake.submittedFields?.patientName || intake.fields.patientName
      if (await streamDicomZip(entries, response, patientName, key => this.storage.stream(key)))
        await this.audit.record(context, { action: 'DICOM_DOWNLOAD_DELIVERED', resourceType: 'hospital-intake',
          resourceId: intake.id, unitId: intake.unitId, metadata: { instanceCount: entries.length } })
      return
    }
    if (
      !context.permissions.includes('attachments.view') ||
      !context.permissions.includes('exams.view')
    )
      throw new ForbiddenException()
    const studies = await this.database
      .getRepository(DicomStudyEntity)
      .findBy({ id: In(grant.studyIds), companyId: context.companyId })
    const examId = studies[0]?.examId
    if (!examId || studies.length !== grant.studyIds.length || studies.some(study => study.examId !== examId))
      throw new NotFoundException('Estudo indisponível.')
    const exam = await this.access.require(examId, context)
    const entries = await this.database.query<DicomZipFile[]>(`
      SELECT s.study_uid AS "studyUid", series.series_uid AS "seriesUid", i.instance_uid AS "instanceUid",
        o.storage_key AS "storageKey", o.sha256, o.size_bytes AS "sizeBytes"
      FROM dicom_studies s JOIN dicom_instances i ON i.study_id=s.id
      LEFT JOIN dicom_series series ON series.id=i.series_id AND series.study_id=s.id
      LEFT JOIN stored_objects o ON o.id=i.object_id AND o.company_id=s.company_id AND o.exam_id=s.exam_id AND o.status='STORED'
      WHERE s.id=ANY($1::uuid[]) AND s.company_id=$2 ORDER BY s.study_uid, series.series_uid, i.instance_uid`,
      [grant.studyIds, context.companyId])
    if (!entries.length) throw new NotFoundException('Sem imagens para baixar.')
    if (entries.some(entry => !entry.storageKey || !entry.seriesUid)) throw new NotFoundException('Arquivos requerem recuperação.')
    if (!(await streamDicomZip(entries, response, exam.patientName, key => this.storage.stream(key)))) return
    await this.audit.record(context, {
      action: 'DICOM_DOWNLOAD_DELIVERED',
      resourceType: 'exam',
      resourceId: exam.id,
      unitId: exam.unitId,
      metadata: { instanceCount: entries.length },
    })
  }
}
