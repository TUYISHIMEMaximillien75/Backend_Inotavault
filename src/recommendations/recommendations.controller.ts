import { Controller, Get, Param, Query, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiSecurity, ApiTags } from '@nestjs/swagger';
import { JwtService } from '@nestjs/jwt';
import type { Request } from 'express';
import { RecommendationsService } from './recommendations.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Public } from '../auth/decorators/public.decorator';
import { User } from '../users/entities/user.entity';

@ApiTags('recommendations')
@Controller('recommendations')
export class RecommendationsController {
  constructor(
    private readonly recommendationsService: RecommendationsService,
    private readonly jwtService: JwtService,
  ) {}

  @ApiSecurity('JWT-auth')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @Get()
  getPersonalized(
    @CurrentUser() user: User,
    @Query('limit') limit?: string,
    @Query('refresh') refresh?: string,
  ) {
    const parsedLimit = limit ? parseInt(limit, 10) : 8;
    const shouldRefresh = refresh === 'true' || refresh === '1';
    return this.recommendationsService.getForUser(user.id, parsedLimit, shouldRefresh);
  }

  @Public()
  @Get('for-you')
  getForYou(
    @Req() req: Request,
    @Query('category') category?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('refresh') refresh?: string,
  ) {
    const parsedPage = page ? parseInt(page, 10) : 1;
    const parsedLimit = limit ? parseInt(limit, 10) : 6;
    const shouldRefresh = refresh === 'true' || refresh === '1';
    const userId = this.extractOptionalUserId(req);
    return this.recommendationsService.getForYouFeed(
      userId,
      category || 'all',
      parsedPage,
      parsedLimit,
      shouldRefresh,
    );
  }

  @Public()
  @Get('feed')
  getFeed(
    @Req() req: Request,
    @Query('category') category?: string,
    @Query('limit') limit?: string,
    @Query('refresh') refresh?: string,
  ) {
    const parsedLimit = limit ? parseInt(limit, 10) : 6;
    const shouldRefresh = refresh === 'true' || refresh === '1';
    const userId = this.extractOptionalUserId(req);
    return this.recommendationsService.getFeed(userId, category || 'all', parsedLimit, shouldRefresh);
  }

  @Public()
  @Get('similar/:songId')
  getSimilar(
    @Param('songId') songId: string,
    @Req() req: Request,
    @Query('limit') limit?: string,
  ) {
    const parsedLimit = limit ? parseInt(limit, 10) : 5;
    const userId = this.extractOptionalUserId(req);
    return this.recommendationsService.getSimilarSongs(songId, userId, parsedLimit);
  }

  private extractOptionalUserId(req: Request): string | null {
    const authHeader = req.headers?.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) return null;
    const token = authHeader.slice(7).trim();
    if (!token) return null;
    try {
      const payload = this.jwtService.verify(token, {
        secret: process.env.JWT_SECRET,
      });
      return typeof payload?.sub === 'string' ? payload.sub : null;
    } catch {
      return null;
    }
  }
}
