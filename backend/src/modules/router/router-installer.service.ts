import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { createHash, randomBytes, randomUUID, X509Certificate } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { DataSource } from 'typeorm'
import { CompanyScopeService } from '../companies/company-scope.service'
import type { CompanyAccessContext } from '../companies/company-context.contracts'
import { OperationalAuditService } from '../companies/operational-audit.service'
import { RouterCryptoService } from './router-crypto.service'
import { RouterMsiService } from './router-msi.service'
import { RouterZipService } from './router-zip.service'

@Injectable()
export class RouterInstallerService {
  constructor(private readonly db: DataSource, private readonly config: ConfigService, private readonly scope: CompanyScopeService,
    private readonly crypto: RouterCryptoService, private readonly audit: OperationalAuditService, private readonly msi: RouterMsiService,
    private readonly zip: RouterZipService) {}
  get root() { return resolve(this.config.get<string>('ROUTER_INSTALLER_ROOT') || '../instalavel') }
  get apiUrl() {
    const value = this.config.get<string>('ROUTER_PUBLIC_API_URL') || this.config.get<string>('PUBLIC_API_URL') || ''
    const url = URL.canParse(value) ? new URL(value) : null
    if (!url || url.protocol !== 'https:' || url.username || url.password || url.search || url.hash)
      throw new ServiceUnavailableException('Configure um endereço HTTPS da API para gerar o Router.')
    return url.toString().replace(/\/$/, '')
  }
  private async readRelease() {
    const apiUrl = this.apiUrl
    const format = this.config.get<string>('ROUTER_INSTALLER_FORMAT') || 'zip'
    if (format !== 'zip' && format !== 'msi') throw new ServiceUnavailableException('Formato de instalador indisponível.')
    let template: Buffer, payload: Buffer
    try { template = await readFile(join(this.root, 'base', 'ClimbeSoftRadRouterSetup.exe')); payload = await readFile(join(this.root, 'base', 'router.payload.zip')) }
    catch (error) {
      Logger.error(`Modelo do Router indisponível em ${this.root}: ${error instanceof Error ? error.message : 'erro de leitura'}`, 'RouterInstallerService')
      throw new ServiceUnavailableException('O instalador do Router ainda não foi preparado no servidor.')
    }
    const templateSha256 = createHash('sha256').update(template).digest('hex')
    const payloadSha256 = createHash('sha256').update(payload).digest('hex')
    let releaseVersion = '0.6.0'
    if (format === 'zip') {
      let release: { templateSha256: string; payloadSha256: string; signingKeySha256: string; routerVersion: string }
      try { release = JSON.parse(await readFile(join(this.root, 'base', 'router.release.json'), 'utf8')) as typeof release }
      catch { throw new ServiceUnavailableException('A versão do aplicativo Router não foi preparada no servidor.') }
      if (!release || !release.routerVersion || release.templateSha256 !== templateSha256 || release.payloadSha256 !== payloadSha256 || release.signingKeySha256 !== this.crypto.signingKeyFingerprint)
        throw new ServiceUnavailableException('Recompile o Router com a chave pública desta API antes de distribuir o instalador.')
      releaseVersion = release.routerVersion
    }
    const certificatePath = this.config.get<string>('ROUTER_TLS_CERT_PATH')
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(new URL(apiUrl).hostname)
    try {
      const certificate = local && certificatePath ? await readFile(certificatePath, 'utf8') : ''
      const tlsCertificateSha256 = certificate ? new X509Certificate(certificate).fingerprint256.replaceAll(':', '') : ''
      return { apiUrl, format, templateSha256, payloadSha256, releaseVersion, certificate, tlsCertificateSha256,
        files: { template, payload } }
    } catch {
      throw new ServiceUnavailableException('O certificado HTTPS local do Router está indisponível.')
    }
  }

  async availability(unitId: string, context: CompanyAccessContext) {
    const unit = await this.scope.requireUnit(unitId, context)
    if (!unit.active) return { available: false }
    try {
      await this.readRelease()
      return { available: true }
    } catch (error) {
      if (error instanceof ServiceUnavailableException) return { available: false }
      throw error
    }
  }

  async prepare(unitId: string, context: CompanyAccessContext) {
    const unit = await this.scope.requireUnit(unitId, context)
    if (!unit.active) throw new ServiceUnavailableException('Ative a unidade antes de baixar seu Router.')
    const { apiUrl, format, templateSha256, payloadSha256, releaseVersion, certificate, tlsCertificateSha256, files } = await this.readRelease()
    const id = randomUUID(), code = randomBytes(32).toString('base64url'), expiresAt = new Date(Date.now() + 7 * 86400000)
    const body = this.crypto.envelope({ schema: 1, installerFormat: format, releaseVersion, unitId, unitName: unit.name, cnpj: unit.cnpj ?? '',
      internalIdentifier: unit.internalIdentifier ?? unit.name, apiUrl, ticketId: id, activationCode: code,
      expiresAt: expiresAt.toISOString(), tlsCertificatePem: certificate,
      templateSha256,
      payloadSha256,
      tlsCertificateSha256 })
    const filename = `Router-${unitId}.${format}`, directory = join(this.root, unitId, id)
    await mkdir(directory, { recursive: true })
    const file = join(directory, filename)
    // A new ticket is bound to this unit. Downloads never contain a persistent agent credential.
    await this.db.transaction(async manager => {
      await manager.query(`INSERT INTO router_installer_tickets(id,company_id,unit_id,code_hash,created_by_user_id,expires_at)
        VALUES($1,$2,$3,$4,$5,$6)`, [id, context.companyId, unitId, createHash('sha256').update(code).digest('hex'), context.userId, expiresAt])
      await writeFile(join(directory, 'router.profile.json'), body, { mode: 0o600 })
      if (format === 'msi') await this.msi.build(directory, unitId)
      else await this.zip.build(directory, unitId, { ...files, profile: body })
      await this.audit.record(context, { action: 'ROUTER_INSTALLER_CREATED', resourceType: 'unit', resourceId: unitId, unitId,
        metadata: { ticketId: id, expiresAt: expiresAt.toISOString(), format, releaseVersion } }, manager)
    })
    return { file, filename, expiresAt, contentType: format === 'zip' ? 'application/zip' : 'application/x-msi' }
  }
}
