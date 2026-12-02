import { Body, Controller, ForbiddenException, Get, Header, HttpCode, Post, Req, StreamableFile, UseGuards } from '@nestjs/common'
import { Throttle } from '@nestjs/throttler'
import { IsString, Matches } from 'class-validator'
import type { Request } from 'express'
import { AccessTokenGuard } from '../auth/guards/access-token.guard'
import { PasswordChangedGuard } from '../auth/guards/password-changed.guard'
import type { CompanyAuthenticatedRequest } from '../companies/company-context.contracts'
import { CompanyContextGuard } from '../companies/company-context.guard'
import { RouterSetupService } from './router-setup.service'

@Controller('router-setup')
@UseGuards(AccessTokenGuard, PasswordChangedGuard, CompanyContextGuard)
export class RouterSetupController {
  constructor(private readonly setup: RouterSetupService) {}

  @Get('assistant')
  @Header('Cache-Control', 'private, no-store')
  async assistant() {
    return new StreamableFile(await this.setup.assistant(), {
      type: 'application/octet-stream', disposition: 'attachment; filename="ClimbeSoftRad-Configurar.exe"',
    })
  }

  @Post('codes')
  @Header('Cache-Control', 'private, no-store')
  code(@Req() req: CompanyAuthenticatedRequest) { return this.setup.issue(req.auth) }
}

class SetupUnitsDto {
  @IsString() @Matches(/^(?:[0-9a-f]{20}|[0-9a-f]{4}(?:-[0-9a-f]{4}){4})$/i)
  code: string
}

@Controller('router/setup')
export class RouterSetupUnitsController {
  constructor(private readonly setup: RouterSetupService) {}

  @Post('units')
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  @Throttle({ burst: { limit: 10, ttl: 10000 }, default: { limit: 30, ttl: 60000 }, sustained: { limit: 100, ttl: 900000 } })
  units(@Body() dto: SetupUnitsDto, @Req() req: Request) {
    if (!req.secure) throw new ForbiddenException('A consulta de unidades exige HTTPS.')
    return this.setup.units(dto.code)
  }
}
