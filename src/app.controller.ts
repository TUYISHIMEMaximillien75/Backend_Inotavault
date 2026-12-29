import { Controller, Get } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { Public } from './auth/decorators/public.decorator';

@Controller()
export class AppController {
  constructor(private dataSource: DataSource) {}

  @Public()
  @Get()
  getHello(): string {
    return 'InotaVault API is running';
  }

  @Public()
  @Get('health')
  async health() {
    try {
      await this.dataSource.query('SELECT 1');
      return { status: 'ok', database: 'connected' };
    } catch (err: any) {
      return { status: 'error', database: 'disconnected', error: err.message };
    }
  }
}
