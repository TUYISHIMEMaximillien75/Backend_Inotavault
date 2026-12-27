import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { JwtModule } from '@nestjs/jwt';
import { Song } from '../songs/entities/song.entity';
import { User } from '../users/entities/user.entity';
import { Repertoire } from '../repertoire/entities/repertoire.entity';
import { SarahAiController } from './sarah-ai.controller';
import { SarahAiService } from './sarah-ai.service';
import { SarahToolsService } from './sarah-tools.service';
import { SarahKnowledge } from './entities/sarah-knowledge.entity';
import { SarahChatLog } from './entities/sarah-chat-log.entity';

@Module({
  imports: [
    TypeOrmModule.forFeature([SarahKnowledge, SarahChatLog, Song, User, Repertoire]),
    JwtModule.register({}),
  ],
  controllers: [SarahAiController],
  providers: [SarahAiService, SarahToolsService],
  exports: [SarahAiService],
})
export class SarahAiModule {}
