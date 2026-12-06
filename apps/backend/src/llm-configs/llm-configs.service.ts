import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { LlmConfigEntity, LlmProviderType } from './entities/llm-config.entity';

const SUPPORTED_PROVIDERS: readonly LlmProviderType[] = [
  'openrouter',
  'antigravity',
  'ollama',
  'anthropic',
];

export interface LlmConfigView {
  id: string;
  name: string;
  provider: LlmProviderType;
  model: string;
  baseUrl: string | null;
  isSelected: boolean;
  hasApiKey: boolean;
  envKeyConfigured: boolean;
  envKeyName: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface ResolvedLlmConfig {
  id?: string;
  name?: string;
  provider: LlmProviderType;
  model: string;
  baseUrl: string;
  apiKey?: string;
}

export interface CreateLlmConfigInput {
  name?: unknown;
  provider?: unknown;
  model?: unknown;
  baseUrl?: unknown;
  apiKey?: unknown;
  isSelected?: unknown;
}

export interface UpdateLlmConfigInput {
  name?: unknown;
  provider?: unknown;
  model?: unknown;
  baseUrl?: unknown;
  apiKey?: unknown;
  isSelected?: unknown;
}

@Injectable()
export class LlmConfigsService {
  constructor(
    @InjectRepository(LlmConfigEntity)
    private readonly configs: Repository<LlmConfigEntity>,
    private readonly configService: ConfigService,
  ) {}

  async list(): Promise<LlmConfigView[]> {
    await this.ensureSeeded();
    const items = await this.configs.find({
      order: { createdAt: 'ASC' },
    });
    return items.map((item) => this.toView(item));
  }

  async create(input: CreateLlmConfigInput): Promise<LlmConfigView> {
    await this.ensureSeeded();
    const name = this.requireNonEmptyString(input.name, 'LLM name is required.', 160);
    const provider = this.requireProvider(input.provider);
    const model = this.requireNonEmptyString(input.model, 'Model name is required.', 160);
    const baseUrl = this.optionalString(input.baseUrl, 255);
    const apiKey = this.optionalString(input.apiKey, 2000);
    const existingCount = await this.configs.count();
    const shouldSelect = input.isSelected === true || existingCount === 0;

    if (shouldSelect) {
      await this.configs.update({ isSelected: true }, { isSelected: false });
    }

    const created = await this.configs.save(
      this.configs.create({
        name,
        provider,
        model,
        baseUrl,
        apiKey,
        isSelected: shouldSelect,
      }),
    );
    return this.toView(created);
  }

  async update(id: string, input: UpdateLlmConfigInput): Promise<LlmConfigView> {
    const existing = await this.configs.findOneBy({ id });
    if (!existing) {
      throw new NotFoundException('LLM configuration not found.');
    }

    if (input.name !== undefined) {
      existing.name = this.requireNonEmptyString(input.name, 'LLM name is required.', 160);
    }
    if (input.provider !== undefined) {
      existing.provider = this.requireProvider(input.provider);
    }
    if (input.model !== undefined) {
      existing.model = this.requireNonEmptyString(input.model, 'Model name is required.', 160);
    }
    if (input.baseUrl !== undefined) {
      existing.baseUrl = this.optionalString(input.baseUrl, 255);
    }
    if (input.apiKey !== undefined) {
      existing.apiKey = this.optionalString(input.apiKey, 2000);
    }
    if (input.isSelected === true && !existing.isSelected) {
      await this.configs.update({ isSelected: true }, { isSelected: false });
      existing.isSelected = true;
    }

    const saved = await this.configs.save(existing);
    return this.toView(saved);
  }

  async select(id: string): Promise<LlmConfigView[]> {
    const target = await this.configs.findOneBy({ id });
    if (!target) {
      throw new NotFoundException('LLM configuration not found.');
    }
    await this.configs.update({ isSelected: true }, { isSelected: false });
    target.isSelected = true;
    await this.configs.save(target);
    return this.list();
  }

  async delete(id: string): Promise<{ deleted: true }> {
    const target = await this.configs.findOneBy({ id });
    if (!target) {
      throw new NotFoundException('LLM configuration not found.');
    }
    const wasSelected = target.isSelected;
    await this.configs.remove(target);

    if (wasSelected) {
      const remaining = await this.configs.find({
        order: { createdAt: 'ASC' },
        take: 1,
      });
      if (remaining[0]) {
        remaining[0].isSelected = true;
        await this.configs.save(remaining[0]);
      }
    }
    return { deleted: true };
  }

  async getSelectedResolved(): Promise<ResolvedLlmConfig> {
    await this.ensureSeeded();
    const selected =
      (await this.configs.findOneBy({ isSelected: true }))
      ?? (await this.configs.find({ order: { createdAt: 'ASC' }, take: 1 }))[0];

    if (!selected) {
      return this.resolveFromEnv('openrouter');
    }
    return this.resolveEntity(selected);
  }

  async resolveById(id: string): Promise<ResolvedLlmConfig> {
    await this.ensureSeeded();
    const config = await this.configs.findOneBy({ id });
    if (!config) {
      throw new BadRequestException('Selected LLM configuration was not found.');
    }
    return this.resolveEntity(config);
  }

  resolveFromEnv(provider: LlmProviderType): ResolvedLlmConfig {
    return {
      provider,
      model: this.defaultModelForProvider(provider),
      baseUrl: this.defaultBaseUrlForProvider(provider),
      apiKey: this.envApiKeyForProvider(provider),
    };
  }

  private resolveEntity(entity: LlmConfigEntity): ResolvedLlmConfig {
    const provider = entity.provider;
    return {
      id: entity.id,
      name: entity.name,
      provider,
      model: entity.model.trim() || this.defaultModelForProvider(provider),
      baseUrl: entity.baseUrl?.trim() || this.defaultBaseUrlForProvider(provider),
      apiKey: entity.apiKey?.trim() || this.envApiKeyForProvider(provider),
    };
  }

  private async ensureSeeded(): Promise<void> {
    const count = await this.configs.count();
    if (count > 0) {
      return;
    }
    const preferredProvider = this.inferDefaultProvider();
    const defaults: Array<{
      name: string;
      provider: LlmProviderType;
      model: string;
      baseUrl: string;
      isSelected: boolean;
    }> = [
      {
        name: 'OpenRouter (hosted models)',
        provider: 'openrouter',
        model: this.defaultModelForProvider('openrouter'),
        baseUrl: this.defaultBaseUrlForProvider('openrouter'),
        isSelected: preferredProvider === 'openrouter',
      },
      {
        name: 'Antigravity (Gemini models)',
        provider: 'antigravity',
        model: this.defaultModelForProvider('antigravity'),
        baseUrl: this.defaultBaseUrlForProvider('antigravity'),
        isSelected: preferredProvider === 'antigravity',
      },
      {
        name: 'Ollama (local model)',
        provider: 'ollama',
        model: this.defaultModelForProvider('ollama'),
        baseUrl: this.defaultBaseUrlForProvider('ollama'),
        isSelected: preferredProvider === 'ollama',
      },
    ];
    await this.configs.save(defaults.map((item) => this.configs.create(item)));
  }

  private inferDefaultProvider(): LlmProviderType {
    const configured = this.configService.get<string>('ANALYSIS_FEATURE_PROVIDER')?.trim();
    if (
      configured === 'openrouter'
      || configured === 'antigravity'
      || configured === 'ollama'
      || configured === 'anthropic'
    ) {
      return configured;
    }
    const hasOpenRouter = Boolean(this.envApiKeyForProvider('openrouter'));
    const hasAntigravity = Boolean(this.envApiKeyForProvider('antigravity'));
    const hasAnthropic = Boolean(this.envApiKeyForProvider('anthropic'));
    if (!hasOpenRouter && hasAntigravity) {
      return 'antigravity';
    }
    if (!hasOpenRouter && !hasAntigravity && hasAnthropic) {
      return 'anthropic';
    }
    return 'openrouter';
  }

  private defaultModelForProvider(provider: LlmProviderType): string {
    if (provider === 'openrouter') {
      return this.configService.get<string>('OPENROUTER_MODEL')?.trim() || 'google/gemini-flash-1.5-8b';
    }
    if (provider === 'antigravity') {
      return this.configService.get<string>('ANTIGRAVITY_MODEL')?.trim() || 'gemini-flash-lite-latest';
    }
    if (provider === 'anthropic') {
      return this.configService.get<string>('ANTHROPIC_MODEL')?.trim() || 'claude-sonnet-5-5';
    }
    return this.configService.get<string>('OLLAMA_MODEL')?.trim() || 'qwen2.5:7b';
  }

  private defaultBaseUrlForProvider(provider: LlmProviderType): string {
    if (provider === 'openrouter') {
      return this.configService.get<string>('OPENROUTER_BASE_URL')?.trim() || 'https://openrouter.ai/api/v1';
    }
    if (provider === 'antigravity') {
      return (
        this.configService.get<string>('ANTIGRAVITY_BASE_URL')?.trim()
        || 'https://generativelanguage.googleapis.com/v1beta/openai'
      );
    }
    if (provider === 'anthropic') {
      return (
        this.configService.get<string>('ANTHROPIC_BASE_URL')?.trim()
        || 'https://api.anthropic.com/v1'
      );
    }
    return (
      this.configService.get<string>('OLLAMA_BASE_URL')?.trim()
      || 'http://host.docker.internal:11434/v1'
    );
  }

  private envKeyNameForProvider(provider: LlmProviderType): string | null {
    if (provider === 'openrouter') {
      return 'OPENROUTER_API_KEY';
    }
    if (provider === 'antigravity') {
      return 'ANTIGRAVITY_API_KEY / GEMINI_API_KEY';
    }
    if (provider === 'anthropic') {
      return 'ANTHROPIC_API_KEY';
    }
    return null;
  }

  private envApiKeyForProvider(provider: LlmProviderType): string | undefined {
    if (provider === 'openrouter') {
      return this.configService.get<string>('OPENROUTER_API_KEY')?.trim() || undefined;
    }
    if (provider === 'antigravity') {
      return (
        this.configService.get<string>('ANTIGRAVITY_API_KEY')?.trim()
        || this.configService.get<string>('GEMINI_API_KEY')?.trim()
        || undefined
      );
    }
    if (provider === 'anthropic') {
      return this.configService.get<string>('ANTHROPIC_API_KEY')?.trim() || undefined;
    }
    return undefined;
  }

  private toView(entity: LlmConfigEntity): LlmConfigView {
    return {
      id: entity.id,
      name: entity.name,
      provider: entity.provider,
      model: entity.model,
      baseUrl: entity.baseUrl,
      isSelected: entity.isSelected,
      hasApiKey: Boolean(entity.apiKey?.trim()),
      envKeyConfigured: entity.provider === 'ollama' ? true : Boolean(this.envApiKeyForProvider(entity.provider)),
      envKeyName: this.envKeyNameForProvider(entity.provider),
      createdAt: entity.createdAt,
      updatedAt: entity.updatedAt,
    };
  }

  private requireProvider(value: unknown): LlmProviderType {
    if (typeof value === 'string' && SUPPORTED_PROVIDERS.includes(value as LlmProviderType)) {
      return value as LlmProviderType;
    }
    throw new BadRequestException('Provider must be openrouter, antigravity, anthropic, or ollama.');
  }

  private requireNonEmptyString(value: unknown, message: string, maxLength: number): string {
    if (typeof value !== 'string' || !value.trim()) {
      throw new BadRequestException(message);
    }
    return value.trim().slice(0, maxLength);
  }

  private optionalString(value: unknown, maxLength: number): string | null {
    if (value === null || value === undefined) {
      return null;
    }
    if (typeof value !== 'string') {
      throw new BadRequestException('Invalid string field.');
    }
    const trimmed = value.trim();
    return trimmed ? trimmed.slice(0, maxLength) : null;
  }
}
