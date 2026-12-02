import { ForbiddenException, Injectable, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { GetObjectCommand } from '@aws-sdk/client-s3'
import archiver from 'archiver'
import { createHash } from 'node:crypto'
import { DataSource } from 'typeorm'
import { AuthUserEntity } from '../../database/entities/auth-user.entity'
import { CompanyScopeService } from '../companies/company-scope.service'
import type { CompanyAccessContext } from '../companies/company-context.contracts'
import { R2ObjectStorage } from '../exams/r2-object-storage.service'
import { RouterCryptoService } from './router-crypto.service'

const fingerprint = (value: Buffer | string) => createHash('sha256').update(value).digest('hex')
const kind = 'hospital-review-v1'
interface ReviewProfile { kind: string; unitId: string; companyId: string; issuedBy: string; expiresAt: string }
export interface SignedProfile { payload: string; signature: string }

@Injectable()
export class RouterReviewService {
  private cache?: { digest: string; bytes: Buffer }
  constructor(private readonly config: ConfigService, private readonly db: DataSource,
    private readonly scopes: CompanyScopeService, private readonly crypto: RouterCryptoService,
    private readonly storage: R2ObjectStorage) {}

  get enabled() { return Boolean(this.config.get<string>('ROUTER_REVIEW_INSTALLER_SHA256')) }

  async setup() {
    const digest = this.config.get<string>('ROUTER_REVIEW_INSTALLER_SHA256')
    if (!digest || !/^[a-f0-9]{64}$/.test(digest)) throw new ServiceUnavailableException('Versão Windows indisponível.')
    if (this.cache?.digest === digest) return this.cache.bytes
    try {
      const obj = await this.storage.getClient().send(new GetObjectCommand({ Bucket: this.storage.bucket,
        Key: `releases/router/revisao/${digest}/ClimbeSoftRadRouterSetup.exe` }))
      if (!obj.Body || !obj.ContentLength || obj.ContentLength > 16 * 1024 * 1024) throw new Error()
      const bytes = Buffer.from(await obj.Body.transformToByteArray())
      if (bytes.toString('ascii', 0, 2) !== 'MZ' || fingerprint(bytes) !== digest) throw new Error()
      this.cache = { digest, bytes }
      return bytes
    } catch { throw new ServiceUnavailableException('O instalador de revisão está indisponível.') }
  }

  async availability(unitId: string, context: CompanyAccessContext) {
    const unit = await this.scopes.requireUnit(unitId, context)
    if (unit.active) {
      try { await this.setup(); return { available: true, mode: 'review' } }
      catch (error) { if (!(error instanceof ServiceUnavailableException)) throw error }
    }
    return { available: false, mode: 'review' }
  }

  async download(unitId: string, context: CompanyAccessContext) {
    const unit = await this.scopes.requireUnit(unitId, context)
    if (!unit.active) throw new ForbiddenException('Unidade inativa.')
    const bytes = await this.setup()
    const expiresAt = new Date(Date.now() + 7 * 86400000).toISOString()
    const profile = this.crypto.envelope({ kind, unitId, unitName: unit.name, companyId: context.companyId,
      issuedBy: context.userId, expiresAt })
    const archive = archiver('zip', { store: true })
    const chunks: Buffer[] = []
    const done = new Promise<Buffer>((resolve, reject) => {
      archive.on('data', (chunk: Buffer) => chunks.push(chunk))
      archive.on('error', reject)
      archive.on('end', () => resolve(Buffer.concat(chunks)))
    })
    archive.append(bytes, { name: 'ClimbeSoftRadRouterSetup.exe' })
    archive.append(profile, { name: 'router.profile.json' })
    archive.append(Buffer.from([
      'ClimbeSoftRad Router | Revisão de lotes', '',
      'Extraia o ZIP e execute ClimbeSoftRadRouterSetup.exe em cada computador.',
      'No menu Iniciar, abra ClimbeSoftRad Router. Clique em Configurar, abra router.profile.json e selecione a pasta de exames.',
      'O mesmo pacote pode vincular computadores à unidade durante sete dias. Cada instalação tem identidade própria.',
      'Ao entrar no Windows o Router volta à bandeja. Para preparar um lote, marque os arquivos na fila e escolha Preparar lote.',
      'No Portal Hospital, abra Importar exames, escolha o arquivo .csrlote e confirme a unidade e o envio.',
    ].join('\r\n'), 'utf8'), { name: 'LEIA-ME.txt' })
    await archive.finalize()
    return done
  }

  async enroll(envelope: SignedProfile, deviceId: string, credential: string) {
    const profile = this.crypto.verifyProfile<ReviewProfile>(envelope)
    if (!profile || profile.kind !== kind || !Number.isFinite(Date.parse(profile.expiresAt)) || Date.parse(profile.expiresAt) <= Date.now())
      throw new UnauthorizedException('Perfil inválido ou expirado. Baixe um novo pacote na Gestão.')
    const user = await this.db.getRepository(AuthUserEntity).findOne({ where: { id: profile.issuedBy, status: 'ACTIVE' },
      select: { id: true, role: true, mustChangePassword: true } })
    if (!user || user.mustChangePassword) throw new ForbiddenException()
    const companies = await this.scopes.available(user.id, user.role === 'ADMIN')
    const company = companies.find(c => c.id === profile.companyId && c.allowedPortals.includes('configuracoes'))
    const unit = company?.units.find(u => u.active && u.id === profile.unitId)
    if (!unit || !company) throw new ForbiddenException('Unidade indisponível para este perfil.')
    const rows = await this.db.query<Array<{ device_id: string }>>(`INSERT INTO router_review_devices(device_id,company_id,unit_id,heartbeat_hash)
      VALUES($1,$2,$3,$4) ON CONFLICT (device_id) DO UPDATE SET last_seen_at=now()
      WHERE router_review_devices.company_id=excluded.company_id AND router_review_devices.unit_id=excluded.unit_id
      AND router_review_devices.heartbeat_hash=excluded.heartbeat_hash RETURNING device_id`,
      [deviceId, company.id, unit.id, fingerprint(credential)])
    if (!rows.length) throw new ForbiddenException('Dispositivo já vinculado.')
    return { unitId: unit.id, unitName: unit.name }
  }

  async heartbeat(authorization?: string) {
    const match = /^Bearer (rv1_[A-Za-z0-9_-]{43})$/.exec(authorization ?? '')
    if (!match) throw new UnauthorizedException()
    const present = await this.db.query<Array<{ device_id: string }>>(`WITH seen AS (
      UPDATE router_review_devices d SET last_seen_at=now() FROM companies c,hospital_units u
      WHERE d.heartbeat_hash=$1 AND c.id=d.company_id AND c.active AND u.id=d.unit_id AND u.active AND u.company_id=c.id
      RETURNING d.device_id) SELECT device_id FROM seen`, [fingerprint(match[1]!)])
    if (!present.length) throw new UnauthorizedException()
  }
}
