import { MigrationInterface, QueryRunner } from 'typeorm';

export class PaymentVoucherUrls1710000000073 implements MigrationInterface {
  async up(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE payments ADD COLUMN voucher_urls jsonb NOT NULL DEFAULT '[]'::jsonb`);
    await q.query(`UPDATE payments SET voucher_urls = jsonb_build_array(voucher_url)
      WHERE voucher_url IS NOT NULL AND voucher_url <> ''`);
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query('ALTER TABLE payments DROP COLUMN voucher_urls');
  }
}
