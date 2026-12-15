import type { MigrationInterface, QueryRunner } from 'typeorm'

export class HospitalPriorExamRequests2130000000000 implements MigrationInterface {
  async up(runner: QueryRunner) {
    await runner.query(`
      CREATE TABLE hospital_prior_exam_requests (
        id uuid PRIMARY KEY,
        intake_id uuid NOT NULL REFERENCES hospital_intakes(id),
        requested_by_user_id uuid NOT NULL REFERENCES auth_users(id),
        observation varchar(1000) NOT NULL,
        requested_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX hospital_prior_exam_requests_latest ON hospital_prior_exam_requests(intake_id, requested_at DESC, id DESC);
      CREATE INDEX hospital_intakes_prior_exam_origin ON hospital_intakes(exam_id) WHERE exam_id IS NOT NULL;
    `)
  }

  async down(runner: QueryRunner) {
    const [row] = await runner.query('SELECT EXISTS(SELECT 1 FROM hospital_prior_exam_requests) AS used') as Array<{ used: boolean }>
    if (row?.used) throw new Error('Existem solicitações de exames anteriores registradas.')
    await runner.query('DROP TABLE hospital_prior_exam_requests; DROP INDEX hospital_intakes_prior_exam_origin;')
  }
}
