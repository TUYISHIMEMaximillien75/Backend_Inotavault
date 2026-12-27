import {
  IsArray,
  IsBoolean,
  IsOptional,
  IsString,
  MaxLength,
  MinLength,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';

export class ChatHistoryItemDto {
  @IsString()
  role: 'user' | 'assistant';

  @IsString()
  @MaxLength(2000)
  content: string;
}

export class SarahApiErrorDto {
  @IsOptional()
  @IsString()
  @MaxLength(16)
  method?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  path?: string;

  @IsOptional()
  status?: number;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  message?: string;

  @IsOptional()
  @IsString()
  @MaxLength(60)
  at?: string;
}

export class SarahPageContextDto {
  @IsOptional()
  @IsString()
  @MaxLength(180)
  pageTitle?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  openSongId?: string;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  visibleErrors?: string[];

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  formHints?: string[];

  @IsOptional()
  @ValidateNested()
  @Type(() => SarahApiErrorDto)
  lastApiError?: SarahApiErrorDto;
}

export class AskSarahDto {
  @IsString()
  @MinLength(1)
  @MaxLength(1500)
  question: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  sessionId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  pagePath?: string;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ChatHistoryItemDto)
  history?: ChatHistoryItemDto[];

  @IsOptional()
  @ValidateNested()
  @Type(() => SarahPageContextDto)
  pageContext?: SarahPageContextDto;
}

export class CreateKnowledgeDto {
  @IsString()
  @MinLength(2)
  @MaxLength(180)
  title: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  category?: string;

  @IsString()
  @MinLength(5)
  @MaxLength(8000)
  content: string;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @IsOptional()
  @IsString()
  sourceLogId?: string;
}

export class UpdateKnowledgeDto {
  @IsOptional()
  @IsString()
  @MinLength(2)
  @MaxLength(180)
  title?: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  category?: string;

  @IsOptional()
  @IsString()
  @MinLength(5)
  @MaxLength(8000)
  content?: string;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}

export class ResolveLogDto {
  @IsBoolean()
  resolved: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  resolvedNote?: string;
}
