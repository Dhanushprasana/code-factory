import { ConfigService } from '@nestjs/config';
import { LlmConfigsService } from './llm-configs.service';

describe('LlmConfigsService', () => {
  const createRepo = () => {
    const store: Array<Record<string, any>> = [];
    let seq = 1;
    return {
      store,
      count: jest.fn(async () => store.length),
      find: jest.fn(async () => [...store]),
      findOneBy: jest.fn(async (where: Record<string, any>) =>
        store.find((item) =>
          Object.entries(where).every(([k, v]) => item[k] === v),
        ) ?? null,
      ),
      create: jest.fn((data: Record<string, any>) => ({
        id: `llm-${seq++}`,
        baseUrl: null,
        apiKey: null,
        isSelected: false,
        createdAt: new Date(),
        updatedAt: new Date(),
        ...data,
      })),
      save: jest.fn(async (entity: any) => {
        const list = Array.isArray(entity) ? entity : [entity];
        for (const item of list) {
          const idx = store.findIndex((s) => s.id === item.id);
          if (idx >= 0) store[idx] = item;
          else store.push(item);
        }
        return entity;
      }),
      update: jest.fn(async (_where: any, patch: Record<string, any>) => {
        for (const item of store) {
          Object.assign(item, patch);
        }
      }),
      remove: jest.fn(async (entity: any) => {
        const idx = store.findIndex((s) => s.id === entity.id);
        if (idx >= 0) store.splice(idx, 1);
      }),
    };
  };

  it('seeds default providers and selects one active LLM', async () => {
    const repo = createRepo();
    const config = new ConfigService({
      OPENROUTER_API_KEY: 'sk-or-test',
      OPENROUTER_MODEL: 'openai/gpt-4o-mini',
    });
    const service = new LlmConfigsService(repo as any, config);

    const list = await service.list();
    expect(list).toHaveLength(3);
    expect(list.filter((item) => item.isSelected)).toHaveLength(1);
    expect(list.find((item) => item.isSelected)?.provider).toBe('openrouter');

    const resolved = await service.getSelectedResolved();
    expect(resolved.provider).toBe('openrouter');
    expect(resolved.model).toBe('openai/gpt-4o-mini');
    expect(resolved.apiKey).toBe('sk-or-test');
  });

  it('switches the single selected LLM via select()', async () => {
    const repo = createRepo();
    const config = new ConfigService({});
    const service = new LlmConfigsService(repo as any, config);

    const initial = await service.list();
    const ollama = initial.find((item) => item.provider === 'ollama')!;

    const updated = await service.select(ollama.id);
    expect(updated.filter((item) => item.isSelected)).toHaveLength(1);
    expect(updated.find((item) => item.isSelected)?.id).toBe(ollama.id);

    const resolved = await service.getSelectedResolved();
    expect(resolved.provider).toBe('ollama');
  });
});
