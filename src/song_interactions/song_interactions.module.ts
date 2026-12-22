import { Module } from '@nestjs/common';
import { SongInteractionsService } from './song_interactions.service';
import { SongInteractionsController } from './song_interactions.controller';
import { TypeOrmModule } from '@nestjs/typeorm';
import { SongInteraction } from './entities/song_interaction.entity';
import { AuthModule } from '../auth/auth.module';

@Module({
  imports: [TypeOrmModule.forFeature([SongInteraction]), AuthModule],
  controllers: [SongInteractionsController],
  providers: [SongInteractionsService],
})
export class SongInteractionsModule {}
