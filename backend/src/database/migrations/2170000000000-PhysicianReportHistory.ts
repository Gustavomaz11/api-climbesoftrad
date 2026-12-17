import type { MigrationInterface, QueryRunner } from 'typeorm'

export class PhysicianReportHistory2170000000000 implements MigrationInterface {
  async up(runner: QueryRunner) {
    await runner.query(`CREATE INDEX report_history_by_physician
      ON exam_report_completions (company_id, physician_user_id, exam_id, version DESC)
      INCLUDE (unit_id, id, finalized_at)`)
  }

  async down(runner: QueryRunner) {
    await runner.query('DROP INDEX report_history_by_physician')
  }
}
