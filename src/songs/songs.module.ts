import { Module } from '@nestjs/common';
import { SongsService } from './songs.service';
import { SongsController } from './songs.controller';
import { PdfAnalyzerService } from './pdf-analyzer.service';
import { OcrService } from './ocr.service';
import { YouTubeSearchService } from './youtube-search.service';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Song } from './entities/song.entity';
import { Like } from '../likes/entities/like.entity';
import { Comment } from '../comments/entities/comment.entity';
import { UsersModule } from '../users/users.module';
import { CloudinaryModule } from '../cloudinary/cloudinary.module';
import { NotificationsModule } from '../notifications/notifications.module';
  
@Module({
  imports: [TypeOrmModule.forFeature([Song, Like, Comment]), UsersModule, CloudinaryModule, NotificationsModule],
  controllers: [SongsController],
  providers: [SongsService, PdfAnalyzerService, OcrService, YouTubeSearchService],
  exports: [SongsService],
})
export class SongsModule { }
