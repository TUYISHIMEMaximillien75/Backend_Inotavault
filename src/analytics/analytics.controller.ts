import { Body, Controller, Get, Post, Query, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { ApiSecurity, ApiTags } from '@nestjs/swagger';
import { Public } from '../auth/decorators/public.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { AdminGuard } from '../admin/guards/admin.guard';
import { AnalyticsService } from './analytics.service';
import { TrackVisitDto } from './dto/track-visit.dto';

@ApiTags('Analytics')
@Controller()
export class AnalyticsController {
  constructor(private readonly analyticsService: AnalyticsService) {}

  @Public()
  @Post('analytics/visit')
  trackVisit(@Body() dto: TrackVisitDto, @Req() req: Request) {
    const userId = (req as any)?.user?.sub || (req as any)?.user?.id || null;
    return this.analyticsService.trackVisit(dto, req, userId);
  }

  @ApiSecurity('JWT-auth')
  @UseGuards(JwtAuthGuard, AdminGuard)
  @Get('admin/analytics/visitors')
  getVisitorAnalytics(
    @Query('range') range?: string,
    @Query('search') search?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    return this.analyticsService.getVisitorAnalytics({
      range,
      search,
      page: page ? Number(page) : 1,
      limit: limit ? Number(limit) : 25,
    });
  }
}
