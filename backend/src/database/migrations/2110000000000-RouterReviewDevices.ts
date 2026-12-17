import type { MigrationInterface, QueryRunner } from 'typeorm'

export class RouterReviewDevices2110000000000 implements MigrationInterface {
  async up(runner: QueryRunner) {
    await runner.query(`CREATE TABLE router_review_devices (
      device_id uuid PRIMARY KEY,
      company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
      unit_id uuid NOT NULL REFERENCES hospital_units(id) ON DELETE CASCADE,
      heartbeat_hash char(64) NOT NULL UNIQUE,
      last_seen_at timestamptz NOT NULL DEFAULT now()
    )`)
    await runner.query('CREATE INDEX idx_router_review_unit ON router_review_devices(company_id, unit_id)')
  }
  async down(runner: QueryRunner) { await runner.query('DROP TABLE router_review_devices') }
}
