/*
 * audit9 pr13 回归测试：MySQL wire 杂项 + nedb $all + 表类型校验
 *   node test/audit9-pr13.test.js
 * 承载缺陷：A9-B#7 未知 COM 命令 1047/08S01；A9-B#8 EXPLAIN 结果集下发；
 *           A9-F#8 nedb 兼容层 $all 数组包含算子；A9-H#6 array 列拒绝普通对象错配。
 * MySQL 用例经真实 socket 收发包断言错误码/结果集；$all 与表校验走公共 JS API。
 */
const assert = require('assert');
const h = require('./issue-mysql-harness.js');
const Database = require('../lib/database.js');
const { Datastore } = require('../lib/nedb_compat.js');

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`ok - ${name}`); }
  catch (e) { failed++; console.error(`not ok - ${name}\n  ${e && e.message}`); }
}

(async () => {
  // A9-B#7：未识别的命令字必须回 ER_UNKNOWN_COM_ERROR = 1047 / SQLSTATE 08S01（兜底前为 1105/HY000）
  await t('audit9 A9-B#7 未知 COM 命令回 ERR 1047 / 08S01', async () => {
    const srv = await h.startServer({ dataDir: ':memory:', noAuth: true });
    const c = await h.rawConnect(srv.address.port);
    try {
      c.sock.write(h.frame(Buffer.from([0x50]), 0));
      const p = await c.read();
      const pl = p.payload || p.raw;
      assert.strictEqual(pl[0], 0xff, '未知命令应回错误包');
      assert.strictEqual(pl.readUInt16LE(1), 1047, 'errno 应为 1047，实际 ' + pl.readUInt16LE(1));
      assert.strictEqual(pl.slice(4, 9).toString('utf8'), '08S01', 'SQLSTATE 应为 08S01');
    } finally {
      c.sock.end();
      await new Promise(r => srv.close(r));
    }
  });

  // A9-B#8：EXPLAIN 应像普通 SELECT 一样下发列定义 + 计划行包，不能只回一个 OK 包
  await t('audit9 A9-B#8 EXPLAIN 下发列定义与执行计划行包', async () => {
    const srv = await h.startServer({ dataDir: ':memory:', noAuth: true });
    const c = await h.rawConnect(srv.address.port);
    try {
      await h.query(c.read, c.sock, 'CREATE TABLE t(a INT, b INT)');
      await h.query(c.read, c.sock, 'INSERT INTO t VALUES(1,2)');
      const res = await h.query(c.read, c.sock, 'EXPLAIN SELECT a FROM t WHERE b = 2');
      assert.ok(res.length > 1, '结果集不应只有单个 OK 包，实际包数 ' + res.length);
      const first = res[0].payload || res[0].raw;
      assert.strictEqual(first[0], 2, '首包应为列数 2（step/detail），实际 ' + first[0]);
      const body = res.map(p => (p.payload || p.raw).toString('binary')).join(' ');
      assert.ok(/SELECT|SCAN|FILTER/.test(body), '应包含执行计划行，实际: ' + body);
    } finally {
      c.sock.end();
      await new Promise(r => srv.close(r));
    }
  });

  // A9-F#8：nedb 兼容层 $all 命中「数组包含全部给定元素」；缺任一元素不命中
  await t('audit9 A9-F#8 nedb $all 数组全含命中、缺元素不命中', async () => {
    const ds = new Datastore();
    try {
      await ds.insert({ _id: '1', tags: ['a', 'b', 'c'] });
      await ds.insert({ _id: '2', tags: ['a', 'd'] });
      const all = await ds.find({ tags: { $all: ['a', 'b'] } });
      assert.deepStrictEqual(all.map(d => d._id), ['1'], '应只命中同时含 a、b 的文档');
      const missing = await ds.find({ tags: { $all: ['a', 'z'] } });
      assert.deepStrictEqual(missing.map(d => d._id), [], '缺少 z 的文档不应命中');
    } finally {
      await ds.stop();
    }
  });

  // A9-F#8：非数组字段 / null 字段 / 空条件 $all:[] 均不命中，且与「无匹配」口径一致
  await t('audit9 A9-F#8 nedb $all 非数组/null/空条件字段不命中', async () => {
    const ds = new Datastore();
    try {
      await ds.insert({ _id: '1', tags: ['a', 'b'], note: 'red', n: null });
      const nonArray = await ds.find({ note: { $all: ['red'] } });
      assert.deepStrictEqual(nonArray.map(d => d._id), [], '标量字段不应被 $all 命中');
      const nullField = await ds.find({ n: { $all: ['x'] } });
      assert.deepStrictEqual(nullField.map(d => d._id), [], 'null 字段不应被 $all 命中');
      const empty = await ds.find({ tags: { $all: [] } });
      assert.deepStrictEqual(empty.map(d => d._id), [], '空条件 $all:[] 应恒不匹配');
    } finally {
      await ds.stop();
    }
  });

  // A9-H#6：array 列必须存数组；普通对象错配在写入侧被拒绝（不再原样落库）
  await t('audit9 A9-H#6 array 列拒绝普通对象错配，合法数组照常落库', async () => {
    const db = new Database(':memory:');
    await db.createTable('t', {
      id: { type: 'integer', primaryKey: true, autoIncrement: true },
      obj: { type: 'object' },
      arr: { type: 'array' },
    });
    await db.insert('t', { obj: { x: 1 }, arr: [1, 2] });
    await assert.rejects(
      () => db.insert('t', { arr: { a: 1 } }),
      /TRUNCATED|1292|incorrect/i,
      '对象写进 array 列应抛类型错误'
    );
    const rows = await db.find('t', {});
    assert.strictEqual(rows.length, 1, '错配行不应落库');
    assert.deepStrictEqual(rows[0].arr, [1, 2]);
    assert.deepStrictEqual(rows[0].obj, { x: 1 });
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
})();
