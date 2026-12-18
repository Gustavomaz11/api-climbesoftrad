import { Body, Controller, Get, Param, ParseUUIDPipe, Post, Query, Req, UseGuards } from '@nestjs/common'
import { ApiBearerAuth, ApiTags, PickType } from '@nestjs/swagger'
import { IsIn, IsInt, IsOptional, IsUUID, Min } from 'class-validator'
import { AccessTokenGuard } from '../auth/guards/access-token.guard'
import { PasswordChangedGuard } from '../auth/guards/password-changed.guard'
import { PermissionGuard } from '../auth/guards/permission.guard'
import { RequirePermissions } from '../auth/require-permissions.decorator'
import type { CompanyAuthenticatedRequest } from '../companies/company-context.contracts'
import { CompanyContextGuard } from '../companies/company-context.guard'
import { ListExamsQueryDto } from './dto/list-exams-query.dto'
import { ExamAssignmentService } from './exam-assignment.service'
import { ExamsService } from './exams.service'

class QueueQuery extends PickType(ListExamsQueryDto, ['page', 'pageSize', 'patientName', 'workflowState'] as const) {
  @IsIn(['UNASSIGNED', 'ASSIGNED']) scope: 'UNASSIGNED' | 'ASSIGNED' = 'UNASSIGNED'
  @IsOptional() @IsUUID() physicianUserId?: string
}

class AssignExamDto {
  @IsUUID() physicianUserId: string
  @IsInt() @Min(1) expectedVersion: number
}

@ApiTags('Fila de exames')
@ApiBearerAuth()
@UseGuards(AccessTokenGuard, PasswordChangedGuard, CompanyContextGuard, PermissionGuard)
@Controller('exam-queue')
export class ExamQueueController {
  constructor(private readonly exams: ExamsService, private readonly assignments: ExamAssignmentService) {}

  @Get('mine/count')
  @RequirePermissions('exams.view')
  mineCount(@Req() request: CompanyAuthenticatedRequest) {
    return this.exams.mineCount(request.auth)
  }

  @Get()
  @RequirePermissions('exams.view', 'exams.assign')
  async list(@Query() query: QueueQuery, @Req() request: CompanyAuthenticatedRequest) {
    const { scope, physicianUserId, ...filters } = query
    const [page, counts] = await Promise.all([
      this.exams.list(filters, request.auth, { scope, physicianUserId }),
      this.exams.queueCounts(request.auth),
    ])
    return { ...page, counts }
  }

  @Get('physicians')
  @RequirePermissions('exams.view', 'exams.assign')
  physicians(@Req() request: CompanyAuthenticatedRequest) {
    return this.assignments.physicians(request.auth)
  }

  @Post(':id/assign')
  @RequirePermissions('exams.view', 'exams.assign')
  assign(@Param('id', ParseUUIDPipe) id: string, @Body() body: AssignExamDto,
    @Req() request: CompanyAuthenticatedRequest) {
    return this.assignments.assign(id, body.physicianUserId, body.expectedVersion, request.auth)
  }
}
