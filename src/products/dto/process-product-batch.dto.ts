import { ArrayNotEmpty, IsArray, IsInt, Min } from 'class-validator';

export class ProcessProductBatchDto {
  @IsArray()
  @ArrayNotEmpty()
  @IsInt({ each: true })
  @Min(1, { each: true })
  productIds: number[];
}
