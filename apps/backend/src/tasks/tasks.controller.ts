import {
  Body,
  Controller,
  Get,
  Logger,
  Param,
  Patch,
  Post,
  Query,
  Res,
  StreamableFile,
} from '@nestjs/common';
import type { Response } from 'express';
import { createReadStream, promises as fs } from 'fs';
import { HarborPackageService } from './harbor-package.service';
import { HarborReferenceValidationService } from './harbor-reference-validation.service';
import { HarborRunnerService } from './harbor-runner.service';
import { ReferenceSolutionsService } from './reference-solutions.service';
import { TasksService } from './tasks.service';

@Controller()
export class TasksController {
  private readonly logger = new Logger(TasksController.name);

  constructor(
    private readonly tasksService: TasksService,
    private readonly referenceSolutions: ReferenceSolutionsService,
    private readonly harborPackages: HarborPackageService,
    private readonly harborRunner: HarborRunnerService,
    private readonly harborReferenceValidation: HarborReferenceValidationService,
  ) {}

  @Get('projects/:id/task-context')
  projectContext(@Param('id') projectId: string) {
    return this.tasksService.getProjectContext(projectId);
  }

  @Get('projects/:id/task-generations')
  generations(@Param('id') projectId: string) {
    return this.tasksService.listGenerations(projectId);
  }

  @Post('projects/:id/tasks/suggest')
  suggest(@Param('id') projectId: string, @Body() body: Record<string, unknown>) {
    return this.tasksService.suggestTasks(projectId, body);
  }

  @Get('projects/:id/tasks')
  projectTasks(@Param('id') projectId: string) {
    return this.tasksService.listProjectTasks(projectId);
  }

  @Post('projects/:id/tasks')
  create(@Param('id') projectId: string, @Body() body: Record<string, unknown>) {
    return this.tasksService.createTask(projectId, body);
  }

  @Get('tasks')
  tasks(@Query('projectId') projectId?: string) {
    return this.tasksService.listTasks(projectId);
  }

  @Get('tasks/:id/versions')
  versions(@Param('id') taskId: string) {
    return this.tasksService.listVersions(taskId);
  }

  @Get('tasks/:id')
  task(@Param('id') taskId: string) {
    return this.tasksService.getTask(taskId);
  }

  @Patch('tasks/:id')
  update(@Param('id') taskId: string, @Body() body: Record<string, unknown>) {
    return this.tasksService.updateTask(taskId, body);
  }

  @Post('tasks/:id/references/generate')
  generateReference(@Param('id') taskId: string, @Body() body: Record<string, unknown>) {
    return this.referenceSolutions.generate(taskId, body);
  }

  @Get('tasks/:id/references')
  references(@Param('id') taskId: string) {
    return this.referenceSolutions.listForTask(taskId);
  }

  @Get('references/:id')
  reference(@Param('id') referenceId: string) {
    return this.referenceSolutions.get(referenceId);
  }

  @Get('references/:id/artifacts')
  referenceArtifacts(@Param('id') referenceId: string) {
    return this.referenceSolutions.getArtifacts(referenceId);
  }

  @Post('references/:id/apply')
  applyReference(@Param('id') referenceId: string) {
    return this.referenceSolutions.applyPatches(referenceId);
  }

  @Get('references/:id/workspace/archive')
  async downloadReferenceWorkspace(@Param('id') referenceId: string) {
    const archive = await this.referenceSolutions.createWorkspaceArchive(referenceId);
    const stream = createReadStream(archive.path);
    stream.once('close', () => {
      void fs.rm(archive.path).catch((error: unknown) => {
        this.logger.error(
          `Could not remove temporary reference archive ${archive.filename}.`,
          error instanceof Error ? error.stack : undefined,
        );
      });
    });
    return new StreamableFile(stream, {
      type: 'application/gzip',
      disposition: `attachment; filename="${archive.filename}"`,
    });
  }

  @Get('references/:id/workspace/tree')
  getReferenceWorkspaceTree(@Param('id') referenceId: string) {
    return this.referenceSolutions.getWorkspaceTree(referenceId);
  }

  @Get('references/:id/workspace/file')
  getReferenceWorkspaceFile(
    @Param('id') referenceId: string,
    @Query('path') filePath?: string,
  ) {
    return this.referenceSolutions.getWorkspaceFileContent(referenceId, filePath);
  }

  @Get('references/:id/workspace/diff')
  getReferenceWorkspaceDiff(
    @Param('id') referenceId: string,
    @Query('path') filePath?: string,
  ) {
    return this.referenceSolutions.getWorkspaceFileDiff(referenceId, filePath);
  }

  @Get('references/:id/workspace/file/raw')
  async getReferenceWorkspaceRawFile(
    @Param('id') referenceId: string,
    @Query('path') filePath: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ): Promise<StreamableFile> {
    const { stream, mimeType, fileName } = await this.referenceSolutions.getWorkspaceRawFileStream(referenceId, filePath);
    res.setHeader('Content-Type', mimeType);
    res.setHeader('Content-Disposition', `inline; filename="${fileName.replace(/"/g, '')}"`);
    return new StreamableFile(stream);
  }

  @Post('references/:id/validation/execute')
  executeReferenceValidation(@Param('id') referenceId: string) {
    return this.referenceSolutions.executeValidation(referenceId);
  }

  @Post('references/:id/validation/harbor')
  executeHarborReferenceValidation(@Param('id') referenceId: string) {
    return this.harborReferenceValidation.startValidation(referenceId);
  }

  @Get('references/:id/validation/harbor')
  getHarborReferenceValidation(@Param('id') referenceId: string) {
    return this.harborReferenceValidation.getValidationStatus(referenceId);
  }
    @Get('references/:id/validation/logs')
  getReferenceValidationLogs(@Param('id') referenceId: string) {
    return this.referenceSolutions.getValidationLogs(referenceId);
  }

  @Get('references/:id/test-cases')
  getReferenceTestCases(@Param('id') referenceId: string) {
    return this.referenceSolutions.getReferenceTestCases(referenceId);
  }

  @Patch('references/:id/review')
  reviewReference(@Param('id') referenceId: string, @Body() body: Record<string, unknown>) {
    return this.referenceSolutions.review(referenceId, body);
  }

  @Post('tasks/:id/finalize')
  finalizeTask(@Param('id') taskId: string, @Body() body: { referenceId?: string } = {}) {
    return this.harborPackages.finalizeTask(taskId, body?.referenceId);
  }

  @Get('harbor-packages')
  listPackages() {
    return this.harborPackages.listPackages();
  }

  @Get('harbor-packages/:packageId')
  getPackage(@Param('packageId') packageId: string) {
    return this.harborPackages.getPackageDetails(packageId);
  }

  @Get('harbor-packages/:packageId/download')
  async downloadPackage(@Param('packageId') packageId: string) {
    const archive = await this.harborPackages.createPackageZip(packageId);
    return new StreamableFile(archive.buffer, {
      type: 'application/zip',
      disposition: `attachment; filename="${archive.filename}"`,
    });
  }

  @Get('harbor/runs')
  listHarborRuns() {
    return this.harborRunner.listRuns();
  }

  @Get('harbor/runs/:jobId/artifacts')
  getHarborRunArtifacts(@Param('jobId') jobId: string) {
    return this.harborRunner.getRunArtifacts(jobId);
  }

  @Get('harbor/runs/:jobId/test-cases')
  getHarborRunTestCases(
    @Param('jobId') jobId: string,
    @Query('packageId') packageId?: string,
  ) {
    return this.harborRunner.getRunTestCases(jobId, packageId);
  }

  @Get('harbor/runs/:jobId/workspace/tree')
  getHarborRunWorkspaceTree(
    @Param('jobId') jobId: string,
    @Query('packageId') packageId?: string,
  ) {
    return this.harborRunner.getRunWorkspaceTree(jobId, packageId);
  }

  @Get('harbor/runs/:jobId/workspace/file')
  getHarborRunWorkspaceFile(
    @Param('jobId') jobId: string,
    @Query('path') filePath?: string,
    @Query('packageId') packageId?: string,
  ) {
    return this.harborRunner.getRunWorkspaceFileContent(jobId, filePath, packageId);
  }

  @Get('harbor/runs/:jobId/workspace/diff')
  getHarborRunWorkspaceDiff(
    @Param('jobId') jobId: string,
    @Query('path') filePath?: string,
    @Query('packageId') packageId?: string,
  ) {
    return this.harborRunner.getRunWorkspaceFileDiff(jobId, filePath, packageId);
  }

  @Get('harbor/runs/:jobId/workspace/file/raw')
  async getHarborRunWorkspaceRawFile(
    @Param('jobId') jobId: string,
    @Query('path') filePath: string | undefined,
    @Query('packageId') packageId: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ): Promise<StreamableFile> {
    const { stream, mimeType, fileName } = await this.harborRunner.getRunWorkspaceRawFileStream(jobId, filePath, packageId);
    res.setHeader('Content-Type', mimeType);
    res.setHeader('Content-Disposition', `inline; filename="${fileName.replace(/"/g, '')}"`);
    return new StreamableFile(stream);
  }

  @Post('harbor/run')
  startHarborRun(
    @Body()
    body: {
      agentId?: string;
      agentIds?: string[];
      packageId?: string;
      packageIds?: string[];
    } = {},
  ) {
    return this.harborRunner.startRun(body);
  }
}
