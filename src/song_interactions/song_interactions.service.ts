import { Injectable } from '@nestjs/common';
import { CreateSongInteractionDto } from './dto/create-song_interaction.dto';
import { UpdateSongInteractionDto } from './dto/update-song_interaction.dto';
import { Repository } from 'typeorm';
import { InjectRepository } from '@nestjs/typeorm';
import { SongInteraction } from './entities/song_interaction.entity';
import { RecommendationsService } from '../recommendations/recommendations.service';

@Injectable()
export class SongInteractionsService {

  constructor(
    @InjectRepository(SongInteraction)
    private readonly songInteractionsRepository: Repository<SongInteraction>,
    private readonly recommendationsService: RecommendationsService,
  ){}

  async create(createSongInteractionDto: CreateSongInteractionDto, ip_address: string, userId?: string | null) {
    const songInteraction = this.songInteractionsRepository.create({
      ...createSongInteractionDto,
      ip_address,
      user_id: userId ?? null,
    });
    const saved = await this.songInteractionsRepository.save(songInteraction);
    this.recommendationsService.invalidateForActivity(userId);
    return saved;
  }

  findAll() {
    return `This action returns all songInteractions`;
  }

  findOne(id: number) {
    return `This action returns a #${id} songInteraction`;
  }

  update(id: number, updateSongInteractionDto: UpdateSongInteractionDto) {
    return `This action updates a #${id} songInteraction`;
  }

  remove(id: number) {
    return `This action removes a #${id} songInteraction`;
  }
}
