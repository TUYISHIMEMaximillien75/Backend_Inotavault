import { Global, Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { RecommendationsController } from './recommendations.controller';
import { RecommendationsService } from './recommendations.service';
import { Song } from '../songs/entities/song.entity';
import { Like } from '../likes/entities/like.entity';
import { Comment } from '../comments/entities/comment.entity';
import { SongInteraction } from '../song_interactions/entities/song_interaction.entity';
import { Repertoire } from '../repertoire/entities/repertoire.entity';
import { RepertoireSong } from '../repertoire/entities/repertoire-song.entity';
import { AuthModule } from '../auth/auth.module';

@Global()
@Module({
  imports: [
    TypeOrmModule.forFeature([Song, Like, Comment, SongInteraction, Repertoire, RepertoireSong]),
    AuthModule,
  ],
  controllers: [RecommendationsController],
  providers: [RecommendationsService],
  exports: [RecommendationsService],
})
export class RecommendationsModule {}
