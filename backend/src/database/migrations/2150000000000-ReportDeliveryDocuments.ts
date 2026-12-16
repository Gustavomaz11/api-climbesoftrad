import type { MigrationInterface, QueryRunner } from 'typeorm'

export class ReportDeliveryDocuments2150000000000 implements MigrationInterface {
  async up(runner: QueryRunner) {
    await runner.query(`
      CREATE TABLE exam_report_delivery_documents (
        completion_id uuid PRIMARY KEY REFERENCES exam_report_completions(id),
        prescription jsonb CHECK (prescription IS NULL OR
          (jsonb_typeof(prescription)='object' AND prescription ? 'signature'
            AND jsonb_typeof(prescription->'signature')='object')),
        attachments jsonb NOT NULL CHECK (jsonb_typeof(attachments)='array')
      );
      CREATE TRIGGER immutable_delivery_documents BEFORE UPDATE OR DELETE
        ON exam_report_delivery_documents FOR EACH ROW EXECUTE FUNCTION prevent_report_deletion();
    `)
  }

  async down(runner: QueryRunner) {
    const [row] = await runner.query(`SELECT EXISTS (SELECT 1 FROM exam_report_delivery_documents
      WHERE prescription IS NOT NULL OR jsonb_array_length(attachments)>0) AS used`) as { used: boolean }[]
    if (row?.used) throw new Error('Existem documentos enviados ao hospital com o laudo.')
    await runner.query('DROP TABLE exam_report_delivery_documents')
  }
}
