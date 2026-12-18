import type { MigrationInterface, QueryRunner } from 'typeorm'

export class ManagementExamQueue2180000000000 implements MigrationInterface {
  async up(runner: QueryRunner) {
    await runner.query(`
      ALTER TABLE exams ADD COLUMN report_assigned_by_user_id uuid REFERENCES auth_users(id) ON DELETE RESTRICT;
      INSERT INTO access_permissions(code, group_name, name)
        VALUES ('exams.assign', 'Exames', 'Atribuir exames e consultar as filas dos médicos na Gestão')
        ON CONFLICT DO NOTHING;
      INSERT INTO access_role_permissions(role_id, permission_code)
        SELECT id, 'exams.assign' FROM access_roles WHERE code='ADMINISTRATOR'
        ON CONFLICT DO NOTHING;
    `)
  }

  async down(runner: QueryRunner) {
    await runner.query(`
      DELETE FROM access_role_permissions WHERE permission_code='exams.assign';
      DELETE FROM access_permissions WHERE code='exams.assign';
      ALTER TABLE exams DROP COLUMN report_assigned_by_user_id;
    `)
  }
}
