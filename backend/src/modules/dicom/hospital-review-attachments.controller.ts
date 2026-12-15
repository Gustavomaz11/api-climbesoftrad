import { Body, Controller, Delete, Get, Param, ParseUUIDPipe, Post, Query, Req, UploadedFile, UseGuards, UseInterceptors } from '@nestjs/common'
import { FileInterceptor } from '@nestjs/platform-express'
import { Type } from 'class-transformer'
import { IsInt, IsOptional, IsString, MaxLength, Min } from 'class-validator'
import { AccessTokenGuard } from '../auth/guards/access-token.guard'
import { PasswordChangedGuard } from '../auth/guards/password-changed.guard'
import { PermissionGuard } from '../auth/guards/permission.guard'
import { RequirePermissions } from '../auth/require-permissions.decorator'
import { CompanyContextGuard } from '../companies/company-context.guard'
import type { CompanyAuthenticatedRequest } from '../companies/company-context.contracts'
import { examAttachmentMaxBytes } from '../exam-attachments/exam-attachment.policy'
import { HospitalReviewAttachmentsService } from './hospital-review-attachments.service'

class AttachmentVersionDto {
  @Type(() => Number) @IsInt() @Min(0) expectedVersion: number
}
class AddHospitalAttachmentDto extends AttachmentVersionDto {
  @IsOptional() @IsString() @MaxLength(255) name?: string
}
class PriorExamFileDto {
  @IsOptional() @IsString() @MaxLength(255) name?: string
}

@Controller('hospital/intakes/:intakeId')
@UseGuards(AccessTokenGuard, PasswordChangedGuard, CompanyContextGuard, PermissionGuard)
export class HospitalReviewAttachmentsController {
  constructor(private readonly attachments: HospitalReviewAttachmentsService) {}

  @Post('attachments') @RequirePermissions('hospital.intake.view', 'hospital.intake.submit')
  @UseInterceptors(FileInterceptor('file', { limits: { files: 1, fields: 2, fieldSize: 2048, fileSize: examAttachmentMaxBytes + 1 } }))
  add(@Param('intakeId', ParseUUIDPipe) id: string, @Body() dto: AddHospitalAttachmentDto,
    @UploadedFile() file: Express.Multer.File | undefined, @Req() request: CompanyAuthenticatedRequest) {
    return this.attachments.add(id, dto.expectedVersion, file, dto.name, request.auth)
  }

  @Post('prior-exam-requests/:requestId/files') @RequirePermissions('hospital.intake.view', 'hospital.intake.submit')
  @UseInterceptors(FileInterceptor('file', { limits: { files: 1, fields: 1, fieldSize: 2048, fileSize: examAttachmentMaxBytes + 1 } }))
  addPriorExam(@Param('intakeId', ParseUUIDPipe) intakeId: string, @Param('requestId', ParseUUIDPipe) requestId: string,
    @Body() dto: PriorExamFileDto, @UploadedFile() file: Express.Multer.File | undefined, @Req() request: CompanyAuthenticatedRequest) {
    return this.attachments.addPriorExam(intakeId, requestId, file, dto.name, request.auth)
  }

  @Delete('attachments/:id') @RequirePermissions('hospital.intake.view', 'hospital.intake.submit')
  remove(@Param('intakeId', ParseUUIDPipe) intakeId: string, @Param('id', ParseUUIDPipe) id: string,
    @Query() query: AttachmentVersionDto, @Req() request: CompanyAuthenticatedRequest) {
    return this.attachments.remove(intakeId, id, query.expectedVersion, request.auth)
  }

  @Get('attachments/:id/access') @RequirePermissions('hospital.intake.view')
  download(@Param('intakeId', ParseUUIDPipe) intakeId: string, @Param('id', ParseUUIDPipe) id: string,
    @Req() request: CompanyAuthenticatedRequest) {
    return this.attachments.download(intakeId, id, request.auth)
  }
}
