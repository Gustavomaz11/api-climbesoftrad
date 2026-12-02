import { ForbiddenException, Injectable, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { createHash, randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { DataSource } from 'typeorm'
import { AuthUserEntity } from '../../database/entities/auth-user.entity'
import type { CompanyAccessContext } from '../companies/company-context.contracts'
import { CompanyScopeService } from '../companies/company-scope.service'

const hash = (code: string) => createHash('sha256').update(code.replaceAll('-', '').toUpperCase()).digest('hex')
interface SetupCode { company_id: string; user_id: string; unit_ids: string[] }

@Injectable()
export class RouterSetupService {
  constructor(private readonly db: DataSource, private readonly scopes: CompanyScopeService, private readonly config: ConfigService) {}

  async assistant() {
    try {
      const path = this.config.get<string>('ROUTER_SETUP_ASSISTANT_PATH') ||
        (this.config.get<string>('NODE_ENV') === 'production' ? '/etc/secrets/router-setup.b64' :
          resolve(__dirname, '../../../../instalavel/ClimbeSoftRad-Configurar.exe'))
      const file = await readFile(path)
      const bytes = path.endsWith('.b64') ? Buffer.from(file.toString('ascii'), 'base64') : file
      if (bytes.toString('ascii', 0, 2) !== 'MZ') throw new Error('Formato inválido')
      return bytes
    } catch {
      throw new ServiceUnavailableException('O assistente de configuração ainda não foi publicado.')
    }
  }

  async issue(context: CompanyAccessContext) {
    if (!context.unitIds.length) throw new ForbiddenException('Nenhuma unidade ativa disponível para configuração.')
    const code = randomBytes(10).toString('hex').toUpperCase().match(/.{4}/g)!.join('-')
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000)
    await this.db.transaction(async manager => {
      await manager.query('DELETE FROM router_setup_codes WHERE expires_at <= now()')
      await manager.query('INSERT INTO router_setup_codes(code_hash, company_id, user_id, unit_ids, expires_at) VALUES ($1,$2,$3,$4,$5)',
        [hash(code), context.companyId, context.userId, context.unitIds, expiresAt])
    })
    return { code, expiresAt }
  }

  // A setup code can list units only. Enrolling a clinical device still requires its own unit-bound ticket.
  async units(code: string) {
    const [grant] = await this.db.query<SetupCode[]>(
      'SELECT company_id, user_id, unit_ids FROM router_setup_codes WHERE code_hash=$1 AND expires_at > now()', [hash(code)])
    const denied = () => new UnauthorizedException('Código expirado ou sem acesso. Gere outro na Gestão.')
    if (!grant) throw denied()
    const user = await this.db.getRepository(AuthUserEntity).findOne({
      where: { id: grant.user_id, status: 'ACTIVE' }, select: { id: true, role: true, mustChangePassword: true },
    })
    if (!user || user.mustChangePassword) throw denied()
    const companies = await this.scopes.available(user.id, user.role === 'ADMIN')
    const company = companies.find(item => item.id === grant.company_id && item.allowedPortals.includes('configuracoes'))
    if (!company) throw denied()
    const scope = new Set(grant.unit_ids)
    const units = company.units.filter(unit => unit.active && scope.has(unit.id)).map(({ id, name }) => ({ id, name }))
    return { units }
  }
}
