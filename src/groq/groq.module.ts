import { Global, Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { GroqKeyState } from './entities/groq-key-state.entity';
import { GroqService } from './groq.service';
import { GroqController } from './groq.controller';

@Global()
@Module({
  imports: [TypeOrmModule.forFeature([GroqKeyState])],
  controllers: [GroqController],
  providers: [GroqService],
  exports: [GroqService],
})
export class GroqModule {}
