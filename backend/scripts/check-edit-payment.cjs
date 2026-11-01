// Real PostgreSQL + TypeORM, isolated temporary tables and rollback only.
require('ts-node/register/transpile-only');
require('reflect-metadata');
const assert = require('node:assert/strict');
const { AppDataSource: db } = require('../src/config/data-source');
const { PaymentsService } = require('../src/modules/payments/application/payments.service');
const entity = name => require(`../src/shared/infrastructure/entities/${name[0]}`)[name[1]];
const Payment = entity(['payment.entity', 'PaymentEntity']);
const Sale = entity(['sale.entity', 'SaleEntity']);
const Lot = entity(['lot.entity', 'LotEntity']);
const Installment = entity(['sale-installment.entity', 'SaleInstallmentEntity']);
const Transaction = entity(['financial-transaction.entity', 'FinancialTransactionEntity']);
(async () => {
  let runner;
  try {
    await db.initialize(); runner = db.createQueryRunner(); await runner.connect(); await runner.startTransaction();
    for (const table of ['payments', 'lots', 'sales', 'sale_installments', 'financial_transactions', 'audit_log', 'clients', 'users']) {
      await runner.query(`CREATE TEMP TABLE ${table} (LIKE public.${table} INCLUDING ALL) ON COMMIT DROP`);
      await runner.query(`CREATE TEMP SEQUENCE edit_test_${table}_id`);
      await runner.query(`ALTER TABLE pg_temp.${table} ALTER COLUMN id SET DEFAULT nextval('pg_temp.edit_test_${table}_id')`);
    }
    await runner.query("INSERT INTO pg_temp.lots(id,project_id,plan_id,code,status) VALUES(2,9,1,'TEST','vendido')");
    await runner.query("INSERT INTO pg_temp.sales(id,project_id,project_number,lot_id,sale_price,total_cuotas,cuota_inicial,valor_cuota) VALUES(10,9,1,2,300,3,0,100)");
    await runner.query("INSERT INTO pg_temp.sale_installments(id,sale_id,installment_no,amount,due_date,status,payment_id) VALUES(1,10,1,100,'2026-10-01','pagado',1),(2,10,2,100,'2026-11-01','pendiente',NULL),(3,10,3,100,'2026-12-01','pendiente',NULL)");
    const allocation = [{saleId:10,installmentId:1,installmentNo:1,dueDate:'2026-10-01',amount:100,kind:'installment'}];
    await runner.query(`INSERT INTO pg_temp.payments(id,project_id,project_number,lot_id,type,amount,amount_usd,status,paid_at,payment_method,installment_allocations)
      VALUES(1,9,1,2,'cuota',100,100,'pagado','2026-10-01T05:00:00Z','efectivo',$1)`, [JSON.stringify(allocation)]);
    await runner.query("INSERT INTO pg_temp.financial_transactions(project_id,payment_id,type,category,concept,amount,txn_date) VALUES(9,1,'ingreso','cuota','Test',100,'2026-10-01')");
    const manager = runner.manager;
    const service = Object.create(PaymentsService.prototype);
    service.dataSource = { transaction: work => manager.transaction(work) };
    service.gateway = { emitToAll() {} };
    const dto = {amount:60,paidAt:'2026-10-03',paymentMethod:'transferencia',reference:'Corregido'};
    await service.edit(1,dto,3);
    const payment = await manager.getRepository(Payment).findOneByOrFail({id:1});
    assert.equal(Number(payment.amountUsd),60); assert.equal(payment.projectNumber,1);
    assert.equal(payment.paidAt.toISOString(),'2026-10-03T05:00:00.000Z');
    assert.equal(payment.installmentAllocations[0].amount,60);
    assert.equal((await manager.getRepository(Installment).findOneByOrFail({id:1})).status,'pendiente');
    const income = await manager.getRepository(Transaction).findOneByOrFail({paymentId:1});
    assert.equal(Number(income.amount),60); assert.equal(income.txnDate.toISOString(),'2026-10-03T05:00:00.000Z');
    assert.equal(income.paymentMethod,'transferencia'); assert.equal(await manager.getRepository(Transaction).count(),1);
    await assert.rejects(() => service.edit(1,{...dto,amount:101},3),/supera el saldo/);
    assert.equal(Number((await manager.getRepository(Payment).findOneByOrFail({id:1})).amountUsd),60,'failed edit rolls back');
    await service.edit(1,{...dto,amount:100},3);
    assert.equal((await manager.getRepository(Installment).findOneByOrFail({id:1})).status,'pagado');
    // An extraordinary correction releases the last installment when the amount decreases.
    await manager.getRepository(Payment).update(1,{isExtraordinary:true});
    await service.edit(1,{...dto,paidAt:'2026-09-30',amount:200},3);
    assert.equal((await manager.getRepository(Installment).findOneByOrFail({id:3})).status,'reducida');
    await service.edit(1,{...dto,amount:100},3);
    assert.equal((await manager.getRepository(Installment).findOneByOrFail({id:3})).status,'pendiente');
    assert.equal(await manager.getRepository(Transaction).count(),1,'editing never duplicates income');
    assert.equal((await runner.query('SELECT count(*)::int AS n FROM pg_temp.audit_log'))[0].n,4);
    console.log('PASS: date, amount, financial income, partial installment, rollback on excess, extraordinary redistribution, restored installment, stable ID and audit. Temporary data rolled back.');
  } finally {
    if (runner) { if (runner.isTransactionActive) await runner.rollbackTransaction(); await runner.release(); }
    if (db.isInitialized) await db.destroy();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
