import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { LlmConfigEntity } from './entities/llm-config.entity';
import { LlmConfigsController } from './llm-configs.controller';
import { LlmConfigsService } from './llm-configs.service';

@Module({
  imports: [TypeOrmModule.forFeature([LlmConfigEntity])],
  controllers: [LlmConfigsController],
  providers: [LlmConfigsService],
  exports: [LlmConfigsService],
})
export class LlmConfigsModule {}
