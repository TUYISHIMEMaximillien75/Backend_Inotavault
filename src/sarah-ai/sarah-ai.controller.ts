import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { JwtService } from '@nestjs/jwt';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import type { Request } from 'express';
import { SarahAiService } from './sarah-ai.service';
import {
  AskSarahDto,
  CreateKnowledgeDto,
  ResolveLogDto,
  UpdateKnowledgeDto,
} from './dto/sarah.dto';
import { Public } from '../auth/decorators/public.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { AdminGuard } from '../admin/guards/admin.guard';
import { User } from '../users/entities/user.entity';

@ApiTags('sarah-ai')
@Controller('sarah-ai')
export class SarahAiController {
  constructor(
    private readonly sarahAiService: SarahAiService,
    private readonly jwtService: JwtService,
    @InjectRepository(User)
    private readonly userRepo: Repository<User>,
  ) {}

  @Public()
  @Post('ask')
  async ask(@Body() dto: AskSarahDto, @Req() req: Request) {
    const optionalUser = await this.extractOptionalUser(req);
    return this.sarahAiService.ask(dto, optionalUser);
  }

  @ApiSecurity('JWT-auth')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, AdminGuard)
  @Get('admin/stats')
  getStats() {
    return this.sarahAiService.getAdminStats();
  }

  @ApiSecurity('JWT-auth')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, AdminGuard)
  @Get('admin/knowledge')
  listKnowledge() {
    return this.sarahAiService.listKnowledge();
  }

  @ApiSecurity('JWT-auth')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, AdminGuard)
  @Post('admin/knowledge')
  createKnowledge(
    @Body() dto: CreateKnowledgeDto,
    @CurrentUser() admin: User,
  ) {
    return this.sarahAiService.createKnowledge(dto, admin);
  }

  @ApiSecurity('JWT-auth')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, AdminGuard)
  @Patch('admin/knowledge/:id')
  updateKnowledge(
    @Param('id') id: string,
    @Body() dto: UpdateKnowledgeDto,
  ) {
    return this.sarahAiService.updateKnowledge(id, dto);
  }

  @ApiSecurity('JWT-auth')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, AdminGuard)
  @Delete('admin/knowledge/:id')
  deleteKnowledge(@Param('id') id: string) {
    return this.sarahAiService.deleteKnowledge(id);
  }

  @ApiSecurity('JWT-auth')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, AdminGuard)
  @Get('admin/logs')
  listLogs(
    @Query('filter') filter?: 'all' | 'low-confidence' | 'unresolved',
    @Query('search') search?: string,
    @Query('limit') limit?: string,
  ) {
    const parsedLimit = limit ? parseInt(limit, 10) : 100;
    const validFilter =
      filter === 'low-confidence' || filter === 'unresolved' ? filter : 'all';
    return this.sarahAiService.listLogs(
      validFilter,
      search,
      Number.isFinite(parsedLimit) ? parsedLimit : 100,
    );
  }

  @ApiSecurity('JWT-auth')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, AdminGuard)
  @Patch('admin/logs/:id/resolve')
  resolveLog(@Param('id') id: string, @Body() dto: ResolveLogDto) {
    return this.sarahAiService.resolveLog(id, dto);
  }

  @ApiSecurity('JWT-auth')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, AdminGuard)
  @Delete('admin/logs/:id')
  deleteLog(@Param('id') id: string) {
    return this.sarahAiService.deleteLog(id);
  }

  private async extractOptionalUser(
    req: Request,
  ): Promise<{ id: string; name?: string; email?: string; role?: string } | null> {
    const authHeader = req.headers?.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) return null;
    const token = authHeader.slice(7).trim();
    if (!token || token === 'undefined' || token === 'null') return null;

    try {
      const payload = this.jwtService.verify(token, {
        secret: process.env.JWT_SECRET,
      });
      const userId = typeof payload?.sub === 'string' ? payload.sub : null;
      if (!userId) return null;
      const user = await this.userRepo.findOne({
        where: { id: userId },
        select: ['id', 'name', 'email', 'role'],
      });
      if (!user) return { id: userId, role: payload?.role };
      return {
        id: user.id,
        name: user.name,
        email: user.email,
        role: user.role,
      };
    } catch {
      return null;
    }
  }
}
