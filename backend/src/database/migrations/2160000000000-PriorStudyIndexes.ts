import type { MigrationInterface, QueryRunner } from 'typeorm'

export class PriorStudyIndexes2160000000000 implements MigrationInterface {
  async up(runner: QueryRunner) {
    await runner.query(`
      CREATE INDEX exams_prior_study_match ON exams (
        company_id, birth_date, lower(btrim(regexp_replace(patient_name, '[[:space:]]+', ' ', 'g'))),
        performed_at DESC
      ) WHERE workflow_state <> 'CANCELLED';
      CREATE INDEX dicom_studies_prior_exam ON dicom_studies (exam_id, company_id);
      CREATE INDEX dicom_instances_prior_study ON dicom_instances (study_id);
    `)
  }

  async down(runner: QueryRunner) {
    await runner.query(`
      DROP INDEX dicom_instances_prior_study;
      DROP INDEX dicom_studies_prior_exam;
      DROP INDEX exams_prior_study_match;
    `)
  }
}
