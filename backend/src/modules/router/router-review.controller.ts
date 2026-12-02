import { Body, Controller, ForbiddenException, Headers, HttpCode, Post, Req } from '@nestjs/common'
import { Throttle } from '@nestjs/throttler'
import { IsBase64, IsDefined, IsObject, IsUUID, Matches, MaxLength, ValidateNested } from 'class-validator'
import { Type } from 'class-transformer'
import type { Request } from 'express'
import { RouterReviewService } from './router-review.service'

class ReviewProfileDto {
  @IsBase64() @MaxLength(16384) payload: string
  @IsBase64() @MaxLength(2048) signature: string
}
class ReviewEnrollmentDto {
  @IsDefined() @IsObject() @ValidateNested() @Type(() => ReviewProfileDto) profile: ReviewProfileDto
  @IsUUID() deviceId: string
  @Matches(/^rv1_[A-Za-z0-9_-]{43}$/) credential: string
}

@Controller('router/review')
export class RouterReviewController {
  constructor(private readonly review: RouterReviewService) {}
  @Post('enroll') @HttpCode(200)
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  enroll(@Body() dto: ReviewEnrollmentDto, @Req() req: Request) {
    if (!req.secure) throw new ForbiddenException('HTTPS obrigatório.')
    return this.review.enroll(dto.profile, dto.deviceId, dto.credential)
  }
  @Post('heartbeat') @HttpCode(204)
  @Throttle({ burst: { limit: 120, ttl: 10000 }, default: { limit: 600, ttl: 60000 } })
  heartbeat(@Req() req: Request, @Headers('authorization') authorization?: string) {
    if (!req.secure) throw new ForbiddenException('HTTPS obrigatório.')
    return this.review.heartbeat(authorization)
  }
}
