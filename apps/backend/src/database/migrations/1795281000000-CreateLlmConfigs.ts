import { MigrationInterface, QueryRunner } from 'typeorm';

export class CreateLlmConfigs1795281000000 implements MigrationInterface {
  name = 'CreateLlmConfigs1795281000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "llm_configs" (
        "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
        "name" character varying(160) NOT NULL,
        "provider" character varying(64) NOT NULL,
        "model" character varying(160) NOT NULL,
        "base_url" character varying(255),
        "api_key" text,
        "is_selected" boolean NOT NULL DEFAULT false,
        "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        "updated_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "PK_llm_configs_id" PRIMARY KEY ("id")
      )
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "llm_configs"`);
  }
}
