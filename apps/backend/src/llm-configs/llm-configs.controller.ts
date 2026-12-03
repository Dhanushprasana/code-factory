import { Body, Controller, Delete, Get, Param, Patch, Post } from '@nestjs/common';
import { LlmConfigsService } from './llm-configs.service';
import type {
  CreateLlmConfigInput,
  UpdateLlmConfigInput,
} from './llm-configs.service';

@Controller('llm-configs')
export class LlmConfigsController {
  constructor(private readonly llmConfigsService: LlmConfigsService) {}

  @Get()
  list() {
    return this.llmConfigsService.list();
  }

  @Post()
  create(@Body() body: CreateLlmConfigInput) {
    return this.llmConfigsService.create(body);
  }

  @Post(':id/select')
  select(@Param('id') id: string) {
    return this.llmConfigsService.select(id);
  }

  @Patch(':id')
  update(@Param('id') id: string, @Body() body: UpdateLlmConfigInput) {
    return this.llmConfigsService.update(id, body);
  }

  @Delete(':id')
  delete(@Param('id') id: string) {
    return this.llmConfigsService.delete(id);
  }
}
