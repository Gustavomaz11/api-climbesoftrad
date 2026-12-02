import { ConflictException, Injectable, NotFoundException } from '@nestjs/common'
import { DataSource, type EntityManager } from 'typeorm'
import { HospitalIntakeEntity } from '../../database/entities/hospital-intake.entity'
import type { CompanyAccessContext } from '../companies/company-context.contracts'
import { CompanyScopeService } from '../companies/company-scope.service'
import { receiptLock } from '../document-uploads/hospital-delivery.policy'
import { stableStudyIdentity } from './dicom-metadata.policy'

export function assertHospitalDraft(row: HospitalIntakeEntity, version: number) {
  if (row.status !== 'DRAFT' || row.version !== version)
    throw new ConflictException('O estudo foi atualizado. Reabra a conferência para revisar as alterações.')
}

@Injectable()
export class HospitalIntakeAccessService {
  constructor(private readonly db: DataSource, private readonly scope: CompanyScopeService) {}

  async require(id: string, context: CompanyAccessContext, manager = this.db.manager) {
    const row = await manager.getRepository(HospitalIntakeEntity).findOneBy({ id, companyId: context.companyId })
    if (!row) throw new NotFoundException('Estudo hospitalar não encontrado.')
    await this.scope.requireUnit(row.unitId, context)
    return row
  }

  async lock(id: string, context: CompanyAccessContext, manager: EntityManager) {
    const row = await this.require(id, context, manager)
    await manager.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [stableStudyIdentity(row.companyId, row.unitId, row.studyUid)])
    await manager.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [receiptLock(row.companyId, row.unitId)])
    return manager.getRepository(HospitalIntakeEntity).findOneOrFail({ where: { id: row.id }, lock: { mode: 'pessimistic_write' } })
  }
}
