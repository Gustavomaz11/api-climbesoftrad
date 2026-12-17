import { Type } from 'class-transformer'
import { IsInt, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator'

export class MyReportsQueryDto {
  @IsOptional() @IsString() @MaxLength(120) search?: string
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(10000000) page = 1
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(50) pageSize = 10
}
