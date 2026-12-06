/* audit9 pr02 回归测试：A9-C#9, A9-D#1, A9-D#2, A9-E#1, A9-E#2（P2 组） */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('../lib/database.js');
const { executeSQL } = require('../lib/sql.js');
const { createMongoServer } = require('../lib/mongo_server.js');

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`ok - ${name}`); }
  catch (e) { failed++; console.error(`not ok - ${name}\n  ${(e && e.message) || e}`); }
}

const mkdir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'a9-pr02-'));
const rmdir = (d) => { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* 忽略 */ } };

(async () => {
  // ---------- A9-C#9：update 不允许改写不可变 _id（$set / 替换文档） ----------
  await t('audit9 A9-C#9 update $set 改写 _id 被拒，原主键行保留', async () => {
    const srv = createMongoServer({ port: 0, dataDir: ':memory:' });
    try {
      const eng = await srv._getEngine('test');
      await eng.createTable('c', {});
      await srv._dispatch('insert', { insert: 'c', $db: 'test', documents: [{ _id: 1, v: 'a' }] });
      const upd = await srv._dispatch('update', {
        update: 'c', $db: 'test',
        updates: [{ q: { _id: 1 }, u: { $set: { _id: 99 } } }]
      });
      assert.strictEqual(upd.ok, 0);
      assert.match(upd.errmsg || '', /immutable field '_id'/);
      const kept = await srv._dispatch('find', { find: 'c', $db: 'test', filter: { _id: 1 } });
      assert.strictEqual(kept.cursor.firstBatch.length, 1);
      const ghost = await srv._dispatch('find', { find: 'c', $db: 'test', filter: { _id: 99 } });
      assert.strictEqual(ghost.cursor.firstBatch.length, 0);
    } finally { srv.close(); }
  });

  // ---------- A9-D#1：close() 目录/混合模式检查点 WAL，无主键表重开不翻倍 ----------
  await t('audit9 A9-D#1 close() 检查点 WAL，无主键表 disk/hybrid 重开不翻倍', async () => {
    for (const mode of ['disk', 'hybrid']) {
      const dir = mkdir();
      let db = new Database(dir, { mode, wal: true, fileLock: false });
      try {
        await db.createTable('t', { v: { type: 'string' }, n: { type: 'integer' } });
        for (let i = 1; i <= 5; i++) await db.insert('t', { v: 'r' + i, n: i });
        await db.close();
        db = new Database(dir, { mode, wal: true, fileLock: false });
        const rows = await db.find('t', {});
        assert.strictEqual(rows.length, 5, `${mode} 模式重开行数应为 5`);
      } finally {
        await db.close();
        rmdir(dir);
      }
    }
  });

  // ---------- A9-D#2：事务标签跨轮次单调，回滚事务重开后不复活 ----------
  await t('audit9 A9-D#2 回滚事务写入重开后不复活（标签不复用）', async () => {
    const dir = mkdir();
    let db = new Database(dir, { mode: 'disk', wal: true, fileLock: false });
    try {
      await db.createTable('t', { id: { type: 'integer', primaryKey: true }, v: { type: 'string' } });
      await db.insert('t', { id: 1, v: 'seed' });
      await db.beginTx();
      await db.insert('t', { id: 2, v: 'rolledback' });
      await db.rollbackTx();
      await db.beginTx();
      await db.insert('t', { id: 3, v: 'committed2' });
      await db.commitTx();
      await db.close();
      db = new Database(dir, { mode: 'disk', wal: true, fileLock: false });
      const rows = await db.find('t', {});
      assert.deepStrictEqual(rows.map(r => r.id).sort((a, b) => a - b), [1, 3]);
    } finally {
      await db.close();
      rmdir(dir);
    }
  });

  // ---------- A9-E#1：RENAME COLUMN 后复合唯一组登记同步迁移 ----------
  await t('audit9 A9-E#1 RENAME COLUMN 后复合唯一约束按新列生效', async () => {
    const db = new Database(':memory:');
    const exec = (sql) => executeSQL(db, sql, [], { safety: false });
    try {
      await exec('CREATE TABLE t(a INT, b INT, c INT, u1 INT, u2 INT, UNIQUE(a,b))');
      await exec('INSERT INTO t VALUES (1,1,10,1,1)');
      await exec('ALTER TABLE t RENAME COLUMN a TO x');
      await assert.rejects(
        () => exec('INSERT INTO t VALUES (1,1,20,1,1)'),
        /Duplicate entry|ER_DUP_ENTRY/
      );
      const rows = await exec('SELECT x, b, c FROM t');
      assert.strictEqual(rows.rows.length, 1);
      assert.deepStrictEqual(rows.rows[0], [1, 1, 10]);
    } finally { await db.close(); }
  });

  // ---------- A9-E#2：列存快路径等值/IN 与行存同口径数值归一 ----------
  await t('audit9 A9-E#2 列存快路径 id = \'3\' 字符串数值可命中', async () => {
    const db = new Database(':memory:');
    const exec = (sql) => executeSQL(db, sql, [], { safety: false });
    try {
      await exec('CREATE TABLE t(id INT, v INT)');
      await exec("INSERT INTO t VALUES (1,10),(2,20),(3,30),(4,40),(5,50)");
      db.convertToColumnar('t');
      const hit = await exec("SELECT COUNT(*) c FROM t WHERE id = '3'");
      assert.strictEqual(hit.rows[0][0], 1);
      const miss = await exec("SELECT COUNT(*) c FROM t WHERE id = '9'");
      assert.strictEqual(miss.rows[0][0], 0);
      const hitNum = await exec('SELECT COUNT(*) c FROM t WHERE id = 3');
      assert.strictEqual(hitNum.rows[0][0], 1);
    } finally { await db.close(); }
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error('FATAL', e); process.exit(1); });
