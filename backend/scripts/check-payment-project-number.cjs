process.env.NODE_ENV = 'production';
const assert = require('node:assert/strict');
const { AppDataSource: db } = require('../dist/config/data-source');
const { PaymentProjectNumber1710000000072: Migration } = require('../dist/database/migrations/1710000000072-PaymentProjectNumber');
(async () => {
  let runner;
  try {
    await db.initialize();
    runner = db.createQueryRunner();
    await runner.connect();
    await runner.startTransaction();
    await runner.query('CREATE SCHEMA test_payment_project_number');
    await runner.query('SET LOCAL search_path TO test_payment_project_number');
    await runner.query('CREATE TABLE payments(id integer PRIMARY KEY, project_id bigint NOT NULL)');
    await runner.query('INSERT INTO payments VALUES (14,9),(15,9),(16,9),(20,10)');
    await new Migration().up(runner);
    assert.deepEqual(await runner.query('SELECT project_number FROM payments WHERE project_id=9 ORDER BY id'),
      [{project_number:1},{project_number:2},{project_number:3}]);
    await runner.query('INSERT INTO payments(id,project_id) VALUES(21,9),(22,10),(23,11)');
    assert.deepEqual(await runner.query('SELECT project_number FROM payments WHERE id>=21 ORDER BY id'),
      [{project_number:4},{project_number:2},{project_number:1}]);
    await runner.query('DELETE FROM payments WHERE id=21');
    await runner.query('INSERT INTO payments(id,project_id) VALUES(24,9)');
    assert.equal((await runner.query('SELECT project_number FROM payments WHERE id=24'))[0].project_number,5);
    console.log('PASS: migration numbers each project independently; new payments continue their own counter; deleted numbers are not reused. All test changes rolled back.');
  } finally {
    if (runner) { await runner.rollbackTransaction(); await runner.release(); }
    if (db.isInitialized) await db.destroy();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
