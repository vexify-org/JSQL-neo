'use strict';
const assert = require('assert');
const { Database, executeSQL } = require('../index.js');

// #513: NTH_VALUE(expr, N) OVER (...) 应有实现，返回窗口帧内第 N 行的值。
(async () => {
  const db = new Database(':memory:');
  const opts = { safety: false };
  await executeSQL(db, 'CREATE TABLE g (id INT, sal INT)', opts);
  await executeSQL(db, 'INSERT INTO g VALUES (1,10),(2,20),(3,30)', opts);

  const r = await executeSQL(db,
    'SELECT id, NTH_VALUE(sal, 2) OVER (ORDER BY id ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING) AS nv FROM g ORDER BY id', opts);
  assert.strictEqual(r.rows.length, 3, '应返回 3 行，不塌缩');
  assert.deepStrictEqual(r.rows.map(x => x[1]), [20, 20, 20], '每行都应取窗口帧内第 2 个值 sal=20');

  // 帧内不足 N 行应返回 NULL
  const r2 = await executeSQL(db,
    'SELECT id, NTH_VALUE(sal, 5) OVER (ORDER BY id ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING) AS nv FROM g ORDER BY id', opts);
  assert.deepStrictEqual(r2.rows.map(x => x[1]), [null, null, null], '帧内不足 5 行应全为 NULL');

  await db.stop();
  console.log('issue-513: PASS');
})().catch(e => {
  console.error('issue-513: FAIL', e.message);
  process.exit(1);
});
