import { Body, Controller, Get, Param, Post, Query, Res, StreamableFile } from '@nestjs/common';
import type { Response } from 'express';
import { AgentBenchmarkService } from './agent-benchmark.service';

@Controller()
export class AgentsBenchmarkController {
  constructor(private readonly benchmarkService: AgentBenchmarkService) {}

  @Post('tasks/:id/agents/execute')
  execute(@Param('id') taskId: string, @Body() body: Record<string, unknown>) {
    return this.benchmarkService.startTaskExecution(taskId, body);
  }

  @Get('tasks/:id/benchmark')
  benchmark(@Param('id') taskId: string) {
    return this.benchmarkService.getTaskBenchmark(taskId);
  }

  @Get('executions/:id')
  execution(@Param('id') executionId: string) {
    return this.benchmarkService.getExecution(executionId);
  }

  @Get('executions/:id/workspace/tree')
  getExecutionWorkspaceTree(@Param('id') executionId: string) {
    return this.benchmarkService.getExecutionWorkspaceTree(executionId);
  }

  @Get('executions/:id/workspace/file')
  getExecutionWorkspaceFile(
    @Param('id') executionId: string,
    @Query('path') filePath?: string,
  ) {
    return this.benchmarkService.getExecutionWorkspaceFileContent(executionId, filePath);
  }

  @Get('executions/:id/workspace/diff')
  getExecutionWorkspaceDiff(
    @Param('id') executionId: string,
    @Query('path') filePath?: string,
  ) {
    return this.benchmarkService.getExecutionWorkspaceFileDiff(executionId, filePath);
  }

  @Get('executions/:id/workspace/file/raw')
  async getExecutionWorkspaceRawFile(
    @Param('id') executionId: string,
    @Query('path') filePath: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ): Promise<StreamableFile> {
    const { stream, mimeType, fileName } = await this.benchmarkService.getExecutionWorkspaceRawFileStream(executionId, filePath);
    res.setHeader('Content-Type', mimeType);
    res.setHeader('Content-Disposition', `inline; filename="${fileName.replace(/"/g, '')}"`);
    return new StreamableFile(stream);
  }

  @Get('executions/:id/logs')
  executionLogs(@Param('id') executionId: string) {
    return this.benchmarkService.getExecutionLogs(executionId);
  }

  @Post('references/:id/hidden-tests')
  configureHiddenTests(@Param('id') referenceId: string, @Body() body: Record<string, unknown>) {
    return this.benchmarkService.configureHiddenTests(referenceId, body);
  }

  @Get('evaluations/:id')
  evaluation(@Param('id') evaluationId: string) {
    return this.benchmarkService.getEvaluation(evaluationId);
  }

  @Get('evaluations/:id/test-cases')
  evaluationTestCases(@Param('id') evaluationId: string) {
    return this.benchmarkService.getEvaluationTestCases(evaluationId);
  }
}
