import { IsDateString, IsObject, IsOptional, IsUUID } from 'class-validator'

export class SaveExamPrescriptionDto {
  @IsObject()
  content: Record<string, unknown>
  @IsOptional() @IsUUID() protocolSelectionId?: string
}

export class SignExamPrescriptionDto extends SaveExamPrescriptionDto {
  @IsUUID() signatureId: string
}

export class PrintExamPrescriptionDto {
  @IsOptional() @IsUUID() signatureId?: string
  @IsOptional() @IsDateString({ strict: true }) signedAt?: string
}
