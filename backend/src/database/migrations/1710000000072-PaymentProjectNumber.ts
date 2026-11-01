import { MigrationInterface, QueryRunner } from 'typeorm';

export class PaymentProjectNumber1710000000072 implements MigrationInterface {
  async up(q: QueryRunner): Promise<void> {
    await q.query('ALTER TABLE payments ADD COLUMN project_number integer');
    await q.query(`WITH numbered AS (
      SELECT id, ROW_NUMBER() OVER (PARTITION BY project_id ORDER BY id)::integer AS number FROM payments
    ) UPDATE payments s SET project_number = n.number FROM numbered n WHERE n.id = s.id`);
    await q.query('ALTER TABLE payments ALTER COLUMN project_number SET NOT NULL');
    await q.query('CREATE UNIQUE INDEX payments_project_number_unique ON payments(project_id, project_number)');
    await q.query(`CREATE TABLE payment_project_counters (
      project_id bigint PRIMARY KEY, last_number integer NOT NULL
    )`);
    await q.query(`INSERT INTO payment_project_counters SELECT project_id, MAX(project_number) FROM payments GROUP BY project_id`);
    await q.query(`CREATE FUNCTION assign_payment_project_number() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        INSERT INTO payment_project_counters(project_id, last_number) VALUES(NEW.project_id, 1)
        ON CONFLICT (project_id) DO UPDATE SET last_number = payment_project_counters.last_number + 1
        RETURNING last_number INTO NEW.project_number;
        RETURN NEW;
      END;
    $$`);
    await q.query(`CREATE TRIGGER payments_assign_project_number BEFORE INSERT ON payments
      FOR EACH ROW EXECUTE FUNCTION assign_payment_project_number()`);
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query('DROP TRIGGER payments_assign_project_number ON payments');
    await q.query('DROP FUNCTION assign_payment_project_number()');
    await q.query('DROP TABLE payment_project_counters');
    await q.query('ALTER TABLE payments DROP COLUMN project_number');
  }
}
