import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { RepositoryAnalysisEntity } from './entities/repository-analysis.entity';
import { AnalysisController } from './analysis.controller';
import { AnalysisProcessor } from './analysis.processor';
import { AnalysisService } from './analysis.service';
import { VectorContextService } from './vector-context.service';
import { RepositoryEntity } from '../repositories/entities/repository.entity';
import { RepositorySnapshotEntity } from '../repositories/entities/repository-snapshot.entity';
import { LlmConfigsModule } from '../llm-configs/llm-configs.module';

@Module({
  imports: [
    BullModule.registerQueue({ name: 'repository-analysis' }),
    LlmConfigsModule,
    TypeOrmModule.forFeature([
      RepositoryAnalysisEntity,
      RepositoryEntity,
      RepositorySnapshotEntity,
    ]),
  ],
  controllers: [AnalysisController],
  providers: [AnalysisService, AnalysisProcessor, VectorContextService],
  exports: [VectorContextService],
})
export class AnalysisModule {}
