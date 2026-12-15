import { MigrationInterface, QueryRunner } from 'typeorm';

/** Move an unpaid terminal amount below one dollar into the preceding unpaid installment. */
export class MergeTinyFinalInstallment1710000000071 implements MigrationInterface {
  async up(q: QueryRunner): Promise<void> {
    await q.query(`
      WITH candidates AS (
        SELECT last.id AS last_id, previous.id AS previous_id, last.amount
        FROM sale_installments last
        JOIN sale_installments previous ON previous.sale_id = last.sale_id
          AND previous.installment_no = last.installment_no - 1
        JOIN sales s ON s.id = last.sale_id
        WHERE last.amount > 0 AND last.amount < 1
          AND last.status IN ('pendiente', 'vencido')
          AND previous.status IN ('pendiente', 'vencido')
          AND last.payment_id IS NULL AND previous.payment_id IS NULL
          AND NOT EXISTS (SELECT 1 FROM sale_installments later
            WHERE later.sale_id = last.sale_id AND later.installment_no > last.installment_no)
          AND NOT EXISTS (SELECT 1 FROM payments p
            WHERE p.lot_id = s.lot_id AND (
              p.due_date IN (last.due_date, previous.due_date)
              OR EXISTS (SELECT 1 FROM jsonb_array_elements(p.installment_allocations) a
                WHERE (a->>'installmentId')::bigint IN (last.id, previous.id))
            ))
      ), updated AS (
        UPDATE sale_installments i SET amount = i.amount + c.amount
        FROM candidates c WHERE i.id = c.previous_id
        RETURNING c.last_id
      )
      DELETE FROM sale_installments i USING updated u WHERE i.id = u.last_id
    `);
  }

  async down(): Promise<void> {
    throw new Error('No se puede separar automaticamente una cuota ya combinada.');
  }
}
