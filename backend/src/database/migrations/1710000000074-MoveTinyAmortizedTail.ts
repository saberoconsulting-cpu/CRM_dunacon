import { MigrationInterface, QueryRunner } from 'typeorm';

/** Keep a cent-sized remainder after extraordinary amortization in the previous payable installment. */
export class MoveTinyAmortizedTail1710000000074 implements MigrationInterface {
  async up(q: QueryRunner): Promise<void> {
    await q.query(`
      WITH candidates AS (
        SELECT last.id AS last_id, previous.id AS previous_id,
          last.amount - COALESCE(alloc.total, 0) AS remainder
        FROM sale_installments last
        JOIN sale_installments previous ON previous.sale_id = last.sale_id
          AND previous.installment_no = last.installment_no - 1
        JOIN sales s ON s.id = last.sale_id
        CROSS JOIN LATERAL (
          SELECT COALESCE(SUM((a.value->>'amount')::numeric), 0) AS total,
            COUNT(*) FILTER (WHERE a.value->>'kind' <> 'term_reduction') AS regular_count
          FROM payments p CROSS JOIN LATERAL jsonb_array_elements(p.installment_allocations) a(value)
          WHERE p.lot_id = s.lot_id AND p.status = 'pagado'
            AND (a.value->>'installmentId')::bigint = last.id
        ) alloc
        WHERE last.status IN ('pendiente', 'vencido') AND previous.status = 'pagado'
          AND last.amount - alloc.total > 0 AND last.amount - alloc.total < 1
          AND alloc.total > 0 AND alloc.regular_count = 0
          AND NOT EXISTS (SELECT 1 FROM sale_installments later
            WHERE later.sale_id = last.sale_id AND later.installment_no > last.installment_no)
          AND NOT EXISTS (SELECT 1 FROM payments p
            CROSS JOIN LATERAL jsonb_array_elements(p.installment_allocations) a(value)
            WHERE p.lot_id = s.lot_id AND p.status <> 'pagado'
              AND (a.value->>'installmentId')::bigint IN (last.id, previous.id))
      ), shifted AS (
        UPDATE sale_installments i SET amount = i.amount + c.remainder, status = 'pendiente'
        FROM candidates c WHERE i.id = c.previous_id
        RETURNING c.last_id, c.remainder
      )
      UPDATE sale_installments i SET amount = i.amount - s.remainder, status = 'reducida'
      FROM shifted s WHERE i.id = s.last_id
    `);
  }

  async down(): Promise<void> {
    throw new Error('No se puede revertir automaticamente un saldo redistribuido entre cuotas.');
  }
}
