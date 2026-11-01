import { MigrationInterface, QueryRunner } from 'typeorm';

export class SaleProjectNumber1710000000071 implements MigrationInterface {
  async up(q: QueryRunner): Promise<void> {
    await q.query('ALTER TABLE sales ADD COLUMN project_number integer');
    await q.query(`WITH numbered AS (
      SELECT id, ROW_NUMBER() OVER (PARTITION BY project_id ORDER BY id)::integer AS number FROM sales
    ) UPDATE sales s SET project_number = n.number FROM numbered n WHERE n.id = s.id`);
    await q.query('ALTER TABLE sales ALTER COLUMN project_number SET NOT NULL');
    await q.query('CREATE UNIQUE INDEX sales_project_number_unique ON sales(project_id, project_number)');
    await q.query(`CREATE TABLE sale_project_counters (
      project_id bigint PRIMARY KEY, last_number integer NOT NULL
    )`);
    await q.query(`INSERT INTO sale_project_counters SELECT project_id, MAX(project_number) FROM sales GROUP BY project_id`);
    await q.query(`CREATE FUNCTION assign_sale_project_number() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        INSERT INTO sale_project_counters(project_id, last_number) VALUES(NEW.project_id, 1)
        ON CONFLICT (project_id) DO UPDATE SET last_number = sale_project_counters.last_number + 1
        RETURNING last_number INTO NEW.project_number;
        RETURN NEW;
      END;
    $$`);
    await q.query(`CREATE TRIGGER sales_assign_project_number BEFORE INSERT ON sales
      FOR EACH ROW EXECUTE FUNCTION assign_sale_project_number()`);
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query('DROP TRIGGER sales_assign_project_number ON sales');
    await q.query('DROP FUNCTION assign_sale_project_number()');
    await q.query('DROP TABLE sale_project_counters');
    await q.query('ALTER TABLE sales DROP COLUMN project_number');
  }
}
