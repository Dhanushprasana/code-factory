import { TasksService } from './tasks.service';

describe('TasksService', () => {
  it('preserves existing task evidence when saving a new version without evidence in input', async () => {
    const existingTask: Record<string, any> = {
      id: 'task-1',
      projectId: 'proj-1',
      generationId: 'gen-1',
      currentVersion: 1,
      title: 'Add unique validation check to ZodArray',
      description: 'Add a unique validation check to ZodArray so duplicate items are rejected.',
      category: 'feature',
      difficulty: 'medium',
      status: 'draft',
      requirements: ['Add unique method to ZodArray', 'Report duplicate elements'],
      acceptanceCriteria: ['Unique passes for distinct values', 'Unique fails for duplicate values'],
      constraints: ['Keep existing ZodArray API compatible'],
      affectedModules: ['packages/tsc'],
      targetFiles: ['packages/tsc/generate.ts'],
      baselineManifest: [{ repositoryId: 'repo-1', snapshotId: 'snap-1', analysisId: 'ana-1', commitSha: 'd40c3299' }],
      contextManifest: {},
      evidence: [
        {
          file_path: 'packages/tsc/generate.ts',
          start_line: 327,
          end_line: 352,
          commit_sha: 'd40c329910436e528d3c26cb1b9179e05abebf05',
          symbol: 'ZodArray',
        },
      ],
    };

    const tasksRepo = {
      findOneBy: jest.fn().mockResolvedValue(existingTask),
      save: jest.fn(async (entity) => entity),
    };
    const versionsRepo = {
      create: jest.fn((entity) => entity),
      save: jest.fn(async (entity) => entity),
    };

    const service = new TasksService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      tasksRepo as any,
      {} as any,
      versionsRepo as any,
    );

    const updated = await service.updateTask('task-1', {
      title: 'Add unique validation check to ZodArray v2',
      description: 'Updated description for adding unique validation check to ZodArray.',
      requirements: ['Add unique method to ZodArray', 'Report duplicate elements cleanly'],
      acceptanceCriteria: ['Unique passes for distinct values', 'Unique fails for duplicate values'],
      constraints: ['Keep existing ZodArray API compatible'],
    });

    expect(updated.currentVersion).toBe(2);
    expect(updated.evidence).toEqual(existingTask.evidence);
    expect(versionsRepo.save).toHaveBeenCalledWith(
      expect.objectContaining({
        taskId: 'task-1',
        version: 2,
        content: expect.objectContaining({
          title: 'Add unique validation check to ZodArray v2',
          evidence: existingTask.evidence,
        }),
      }),
    );
  });
});
