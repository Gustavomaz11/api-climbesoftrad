import type { MigrationInterface, QueryRunner } from 'typeorm'

export class RouterSetupCodes2100000000000 implements MigrationInterface {
  async up(query: QueryRunner): Promise<void> {
    await query.query(`CREATE TABLE router_setup_codes (
      code_hash char(64) PRIMARY KEY,
      company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
      user_id uuid NOT NULL REFERENCES auth_users(id) ON DELETE CASCADE,
      unit_ids uuid[] NOT NULL,
      expires_at timestamptz NOT NULL
    );
    CREATE INDEX router_setup_codes_expiry ON router_setup_codes(expires_at)`)
  }

  async down(query: QueryRunner): Promise<void> {
    await query.query('DROP TABLE router_setup_codes')
  }
}
