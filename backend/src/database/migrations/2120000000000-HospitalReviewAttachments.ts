import type { MigrationInterface, QueryRunner } from 'typeorm'

export class HospitalReviewAttachments2120000000000 implements MigrationInterface {
  async up(runner: QueryRunner) {
    await runner.query(`
      ALTER TABLE stored_objects ADD COLUMN hospital_intake_id uuid REFERENCES hospital_intakes(id);
      ALTER TABLE stored_objects DROP CONSTRAINT stored_objects_size_bytes_check;
      ALTER TABLE stored_objects ADD CONSTRAINT stored_objects_size_bytes_check CHECK (
        (hospital_intake_id IS NULL AND size_bytes > 0) OR
        (hospital_intake_id IS NOT NULL AND size_bytes BETWEEN 0 AND 10485760)
      );
      CREATE INDEX stored_objects_hospital_intake ON stored_objects(hospital_intake_id)
        WHERE hospital_intake_id IS NOT NULL;
      ALTER TABLE exam_attachments DROP CONSTRAINT exam_attachments_category_check;
      ALTER TABLE exam_attachments ADD CONSTRAINT exam_attachments_category_check
        CHECK (category IN ('ORDER','QUESTIONNAIRE','COMPARATIVE','HOSPITAL'));
    `)
  }

  async down(runner: QueryRunner) {
    const [row] = await runner.query(
      'SELECT EXISTS(SELECT 1 FROM stored_objects WHERE hospital_intake_id IS NOT NULL) AS used',
    ) as [{ used: boolean }]
    if (row.used) throw new Error('Existem anexos hospitalares vinculados a esta migração.')
    await runner.query(`
      ALTER TABLE exam_attachments DROP CONSTRAINT exam_attachments_category_check;
      ALTER TABLE exam_attachments ADD CONSTRAINT exam_attachments_category_check
        CHECK (category IN ('ORDER','QUESTIONNAIRE','COMPARATIVE'));
      ALTER TABLE stored_objects DROP CONSTRAINT stored_objects_size_bytes_check;
      ALTER TABLE stored_objects ADD CONSTRAINT stored_objects_size_bytes_check CHECK (size_bytes > 0);
      ALTER TABLE stored_objects DROP COLUMN hospital_intake_id;
    `)
  }
}
