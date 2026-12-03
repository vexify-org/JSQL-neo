'use strict';
const assert = require('assert');
const { Database, executeSQL } = require('../index.js');

// #515: 标量函数包裹 / 参与算术的窗口聚合不能塌缩成单行，必须保留分区。
(async () => {
  const db = new Database(':memory:');
  const o = { safety: false };
  await executeSQL(db, "CREATE TABLE g (id INT, dept TEXT, sal INT)", o);
  await executeSQL(db, "INSERT INTO g VALUES (1,'x',100),(2,'x',200),(3,'y',150),(4,'y',250)", o);

  const expected = [[1, 300], [2, 300], [3, 400], [4, 400]];
  const queries = [
    'SELECT id, SUM(sal) OVER (PARTITION BY dept) AS s FROM g ORDER BY id',
    'SELECT id, COALESCE(SUM(sal) OVER (PARTITION BY dept), -1) AS s FROM g ORDER BY id',
    'SELECT id, IFNULL(SUM(sal) OVER (PARTITION BY dept), -1) AS s FROM g ORDER BY id',
    'SELECT id, SUM(sal) OVER (PARTITION BY dept) + 0 AS s FROM g ORDER BY id',
    'SELECT id, ABS(SUM(sal) OVER (PARTITION BY dept)) AS s FROM g ORDER BY id',
  ];
  for (const q of queries) {
    const r = await executeSQL(db, q, o);
    assert.deepStrictEqual(r.rows, expected, `查询塌缩或分区丢失: ${q}\n实际 ${JSON.stringify(r.rows)}`);
  }

  await db.stop();
  console.log('issue-515: PASS');
})().catch(e => {
  console.error('issue-515: FAIL', e.message);
  process.exit(1);
});
