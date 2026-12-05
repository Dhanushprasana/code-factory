import { Body, Controller, Get, Param, Post, Query, Res, StreamableFile } from '@nestjs/common';
import type { Response } from 'express';
import { AnalysisService } from './analysis.service';

@Controller()
export class AnalysisController {
  constructor(private readonly analysisService: AnalysisService) {}

  @Post('repositories/:id/analyze')
  startAnalysis(
    @Param('id') repositoryId: string,
    @Body() body: { commitSha?: unknown; llmConfigId?: unknown } | null = {},
  ) {
    return this.analysisService.startAnalysis(repositoryId, body);
  }

  @Get('repositories/:id/analyses')
  listAnalyses(@Param('id') repositoryId: string) {
    return this.analysisService.listForRepository(repositoryId);
  }

  @Get('analyses/:id')
  getAnalysis(@Param('id') analysisId: string) {
    return this.analysisService.getAnalysis(analysisId);
  }

  @Get('analyses/:id/summary')
  getSummary(@Param('id') analysisId: string) {
    return this.analysisService.getSummary(analysisId);
  }

  @Get('analyses/:id/live-browser')
  getLiveBrowserState(@Param('id') analysisId: string) {
    return this.analysisService.getLiveBrowserState(analysisId);
  }

  @Get('analyses/:id/graph')
  getGraph(@Param('id') analysisId: string) {
    return this.analysisService.getGraph(analysisId);
  }

  @Post('analyses/:id/features')
  extractFeatures(
    @Param('id') analysisId: string,
    @Body() body: { provider?: unknown; llmConfigId?: unknown } | null = {},
  ) {
    return this.analysisService.extractFeaturesWithLlm(analysisId, body);
  }

  @Post('analyses/:id/context')
  startContext(@Param('id') analysisId: string) {
    return this.analysisService.startContextGeneration(analysisId);
  }

  @Post('analyses/:id/regression')
  startRegression(@Param('id') analysisId: string) {
    return this.analysisService.startRegressionTests(analysisId);
  }

  @Get('analyses/:id/regression/logs')
  getRegressionLogs(@Param('id') analysisId: string) {
    return this.analysisService.getRegressionLogs(analysisId);
  }

  @Get('analyses/:id/test-cases')
  getTestCases(@Param('id') analysisId: string) {
    return this.analysisService.getTestCases(analysisId);
  }

  @Get('analyses/:id/context.md')
  async getContextMarkdown(@Param('id') analysisId: string) {
    return this.analysisService.getContextMarkdown(analysisId);
  }

  @Get('analyses/:id/file')
  getFileContent(
    @Param('id') analysisId: string,
    @Query('path') filePath?: string,
  ) {
    return this.analysisService.getFileContent(analysisId, filePath);
  }

  @Get('analyses/:id/file/raw')
  async getRawFile(
    @Param('id') analysisId: string,
    @Query('path') filePath: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ): Promise<StreamableFile> {
    const { stream, mimeType, fileName } = await this.analysisService.getRawFileStream(analysisId, filePath);
    res.setHeader('Content-Type', mimeType);
    res.setHeader('Content-Disposition', `inline; filename="${fileName.replace(/"/g, '')}"`);
    return new StreamableFile(stream);
  }
}
