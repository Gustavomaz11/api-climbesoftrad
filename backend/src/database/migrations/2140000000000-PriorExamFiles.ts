import type { MigrationInterface, QueryRunner } from 'typeorm'

export class PriorExamFiles2140000000000 implements MigrationInterface {
  async up(runner: QueryRunner) {
    await runner.query(`
      ALTER TABLE exam_attachments ADD COLUMN prior_exam_request_id uuid REFERENCES hospital_prior_exam_requests(id),
        ADD CONSTRAINT prior_exam_files_hospital CHECK (prior_exam_request_id IS NULL OR category='HOSPITAL');
      CREATE INDEX exam_attachments_prior_request ON exam_attachments(prior_exam_request_id) WHERE prior_exam_request_id IS NOT NULL;
      DROP TRIGGER workflow_attachment ON exam_attachments;
      CREATE TRIGGER workflow_attachment AFTER INSERT ON exam_attachments
        FOR EACH ROW WHEN (NEW.prior_exam_request_id IS NULL) EXECUTE FUNCTION workflow_evidence_changed();
      CREATE TRIGGER workflow_attachment_update AFTER UPDATE OF superseded_at,validation_status ON exam_attachments
        FOR EACH ROW EXECUTE FUNCTION workflow_evidence_changed();
      CREATE INDEX exam_comparatives_active_reference ON exam_comparatives(comparative_exam_id) WHERE active;
      ALTER TABLE dicom_viewer_grants ADD COLUMN purpose varchar(8) CHECK (purpose IN ('VIEWER','DOWNLOAD'));
      ALTER TABLE dicom_viewer_grants ALTER COLUMN purpose SET DEFAULT 'VIEWER';
    `)
  }
  async down(runner: QueryRunner) {
    const [row] = await runner.query('SELECT EXISTS (SELECT 1 FROM exam_attachments WHERE prior_exam_request_id IS NOT NULL) AS used') as Array<{ used: boolean }>
    if (row?.used) throw new Error('Existem arquivos vinculados a solicitações de exames anteriores.')
    await runner.query(`DELETE FROM dicom_viewer_grants WHERE purpose='DOWNLOAD';
      ALTER TABLE dicom_viewer_grants DROP COLUMN purpose;
      DROP INDEX exam_comparatives_active_reference;
      DROP TRIGGER workflow_attachment ON exam_attachments;
      DROP TRIGGER workflow_attachment_update ON exam_attachments;
      CREATE TRIGGER workflow_attachment AFTER INSERT OR UPDATE OF superseded_at,validation_status ON exam_attachments
        FOR EACH ROW EXECUTE FUNCTION workflow_evidence_changed();
      ALTER TABLE exam_attachments DROP COLUMN prior_exam_request_id;`)
  }
}
