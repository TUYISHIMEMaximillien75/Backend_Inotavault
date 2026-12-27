import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Patch,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { GroqService } from './groq.service';
import type { GroqKeySlot } from './entities/groq-key-state.entity';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { AdminGuard } from '../admin/guards/admin.guard';

@ApiTags('groq-admin')
@ApiSecurity('JWT-auth')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, AdminGuard)
@Controller('admin/groq')
export class GroqController {
  constructor(private readonly groqService: GroqService) {}

  @Get('status')
  getStatus() {
    return this.groqService.getStatus();
  }

  @Patch('swap')
  async swap(@Body() body: { slot?: GroqKeySlot }) {
    try {
      return await this.groqService.swapActiveSlot(body?.slot);
    } catch (err: any) {
      throw new BadRequestException(err?.message || 'Unable to swap API key');
    }
  }

  @Post('test')
  test(@Body() body: { slot?: GroqKeySlot }) {
    const slot: GroqKeySlot = body?.slot === 'backup' ? 'backup' : 'primary';
    return this.groqService.testSlot(slot);
  }

  @Post('reset-usage')
  resetUsage(@Body() body: { slot?: GroqKeySlot }) {
    return this.groqService.resetUsage(body?.slot);
  }
}
