import { Controller, Get, Post, Body, Patch, Param, Delete, Ip, Req } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import type { Request } from 'express';
import { SongInteractionsService } from './song_interactions.service';
import { CreateSongInteractionDto } from './dto/create-song_interaction.dto';
import { UpdateSongInteractionDto } from './dto/update-song_interaction.dto';
import { Public } from '../auth/decorators/public.decorator';

@Controller('song-interactions')
export class SongInteractionsController {
  constructor(
    private readonly songInteractionsService: SongInteractionsService,
    private readonly jwtService: JwtService,
  ) { }

  @Public()
  @Post()
  create(@Body() createSongInteractionDto: CreateSongInteractionDto, @Ip() ip_address: string, @Req() req: Request) {
    let userId: string | null = null;
    const authHeader = req.headers?.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      try {
        const payload = this.jwtService.verify(authHeader.slice(7).trim(), {
          secret: process.env.JWT_SECRET,
        });
        if (typeof payload?.sub === 'string') userId = payload.sub;
      } catch {
        // Ignore invalid tokens for public interaction logging
      }
    }
    return this.songInteractionsService.create(createSongInteractionDto, ip_address, userId);
  }

  @Get()
  findAll() {
    return this.songInteractionsService.findAll();
  }

  @Get(':id')
  findOne(@Param('id') id: string) {
    return this.songInteractionsService.findOne(+id);
  }

  @Patch(':id')
  update(@Param('id') id: string, @Body() updateSongInteractionDto: UpdateSongInteractionDto) {
    return this.songInteractionsService.update(+id, updateSongInteractionDto);
  }

  @Delete(':id')
  remove(@Param('id') id: string) {
    return this.songInteractionsService.remove(+id);
  }
}
