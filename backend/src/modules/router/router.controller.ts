import { Body, Controller, ForbiddenException, Get, Header, Param, ParseUUIDPipe, Post, Req, StreamableFile, UseGuards } from '@nestjs/common'
import type { Request } from 'express'
import { Throttle } from '@nestjs/throttler'
import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { AccessTokenGuard } from '../auth/guards/access-token.guard'
import { PasswordChangedGuard } from '../auth/guards/password-changed.guard'
import { CompanyContextGuard } from '../companies/company-context.guard'
import type { CompanyAuthenticatedRequest } from '../companies/company-context.contracts'
import { ActivateRouterDto, RouterActivationService } from './router-activation.service'
import { RouterInstallerService } from './router-installer.service'
import { RouterReviewService } from './router-review.service'

@Controller('hospital-units/:id/router-installer')
@UseGuards(AccessTokenGuard, PasswordChangedGuard, CompanyContextGuard)
export class RouterInstallerController {
  constructor(private readonly installers: RouterInstallerService, private readonly review: RouterReviewService) {}

  @Get()
  @Header('Cache-Control', 'private, no-store')
  availability(@Param('id', ParseUUIDPipe) id: string, @Req() request: CompanyAuthenticatedRequest) {
    return this.review.enabled ? this.review.availability(id, request.auth) : this.installers.availability(id, request.auth)
  }

  @Post()
  @Header('Cache-Control', 'private, no-store')
  async download(@Param('id', ParseUUIDPipe) id: string, @Req() request: CompanyAuthenticatedRequest) {
    if (this.review.enabled) {
      const bytes = await this.review.download(id, request.auth)
      return new StreamableFile(bytes, { type: 'application/zip', disposition: `attachment; filename="Router-${id}.zip"`, length: bytes.length })
    }
    const result = await this.installers.prepare(id, request.auth), info = await stat(result.file)
    return new StreamableFile(createReadStream(result.file), { type: result.contentType,
      disposition: `attachment; filename="${result.filename}"`, length: info.size })
  }
}

@Controller('router')
export class RouterActivationController {
  constructor(private readonly activation: RouterActivationService) {}
  @Post('activate')
  @Throttle({ burst: { limit: 10, ttl: 10000 }, default: { limit: 30, ttl: 60000 }, sustained: { limit: 100, ttl: 900000 } })
  activate(@Body() dto: ActivateRouterDto, @Req() request: Request) {
    if (!request.secure) throw new ForbiddenException('A ativação do Router exige HTTPS.')
    return this.activation.activate(dto)
  }
}
