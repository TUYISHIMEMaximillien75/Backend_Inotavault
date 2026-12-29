import { Module, OnApplicationBootstrap } from "@nestjs/common";
import { TypeOrmModule } from "@nestjs/typeorm";
import { typeOrmConfig } from "./database/typeorm.config";
import { UsersModule } from "./users/users.module";

import { APP_GUARD } from "@nestjs/core";
import { JwtAuthGuard } from "./auth/guards/jwt-auth.guard";

import { AuthModule } from "./auth/auth.module";
import { SongsModule } from './songs/songs.module';
import { CloudinaryModule } from './cloudinary/cloudinary.module';
import { CommentsModule } from './comments/comments.module';
import { LikesModule } from './likes/likes.module';
import { SongInteractionsModule } from './song_interactions/song_interactions.module';
import { RepertoireModule } from './repertoire/repertoire.module';
import { NotificationsModule } from './notifications/notifications.module';
import { AdminModule } from './admin/admin.module';
import { RecommendationsModule } from './recommendations/recommendations.module';
import { SarahAiModule } from './sarah-ai/sarah-ai.module';
import { GroqModule } from './groq/groq.module';
import { AnalyticsModule } from './analytics/analytics.module';
import { AppController } from './app.controller';

@Module({
  imports: [TypeOrmModule.forRoot(typeOrmConfig), GroqModule, UsersModule, AuthModule, SongsModule, CloudinaryModule, CommentsModule, LikesModule, SongInteractionsModule, RepertoireModule, NotificationsModule, AdminModule, RecommendationsModule, SarahAiModule, AnalyticsModule],
  controllers: [AppController],
  providers: [
    {
      provide: APP_GUARD,
      useClass: JwtAuthGuard,
    },
  ],
})
export class AppModule implements OnApplicationBootstrap {
  onApplicationBootstrap() {
    console.log("NestJS bootstrapped — TypeORM should be connected!");
  }
}
