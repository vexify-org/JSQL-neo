/*
 * audit9 pr06 回归测试：崩溃恢复组 5 条 P3 缺陷。
 *
 * 基线 49cc619 复现：
 *   - D#3：ROLLBACK TO SAVEPOINT 后目录模式表文件未整表重写，保存点后写入的行复活；
 *   - D#4：表 .jsql 文件缺失时 getTables()/hasTable() 仍报存在，查询才抛 1146；
 *   - D#5：未开启事务时 commitTx()/rollbackTx() 静默成功，并写 txundefined 污染 WAL；
 *   - D#6：legacy 文件模式关闭 WAL 后 autocommit 不触发快照保存，崩溃重开丢行/丢表结构；
 *   - D#7：meta.json 损坏兜底重建 schema 置空对象，列定义与约束随恢复全部丢失。
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('../lib/database');

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`ok - ${name}`); }
  catch (e) { failed++; console.error(`not ok - ${name}\n  ${e && e.message}`); }
}

function freshDir(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `jsql-a9-pr06-${tag}-`));
}

const isErrno = (e, code) => Number(e && (e.errno || e.code)) === code;

(async () => {
  // ---------- A9-D#3：回滚到保存点后目录模式整表重写，不落盘保存点之后的行 ----------
  await t('audit9 A9-D#3 ROLLBACK TO SAVEPOINT 后重开不复活保存点后的行', async () => {
    const dir = freshDir('d3');
    try {
      let db = new Database(dir, { mode: 'disk', wal: true, fileLock: false });
      await db.createTable('t', { id: { type: 'integer', primaryKey: true }, v: { type: 'string' } });
      await db.insert('t', { id: 1, v: 'orig' });
      await db.beginTx();
      await db.insert('t', { id: 2, v: 'before-sp' });
      await db.savepoint('sp1');
      await db.insert('t', { id: 3, v: 'after-sp' });
      db._flushDirty(); // 模拟后台增量刷盘：保存点后写入已落盘到 t.jsql
      await db.rollbackTo('sp1');
      await db.close();

      db = new Database(dir, { mode: 'disk', wal: true, fileLock: false });
      try {
        const rows = await db.find('t', {});
        assert.deepStrictEqual(rows.map((r) => r.id), [1, 2]);
      } finally { await db.close(); }
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  // ---------- A9-D#4：表文件缺失时 hasTable/getTables 判否，find 抛 1146 ----------
  await t('audit9 A9-D#4 表文件缺失报不存在，不再被 getTables/hasTable 列为存在', async () => {
    const dir = freshDir('d4');
    try {
      let db = new Database(dir, { mode: 'disk', wal: false, fileLock: false });
      await db.createTable('a', { id: { type: 'integer', primaryKey: true }, v: { type: 'string' } });
      await db.createTable('b', { id: { type: 'integer', primaryKey: true }, v: { type: 'string' } });
      await db.insert('a', { id: 1, v: 'alpha' });
      const bFile = db._tableFile('b');
      await db.close();

      fs.rmSync(bFile, { force: true }); // 模拟崩溃/块丢失导致表文件缺失

      db = new Database(dir, { mode: 'disk', wal: false, fileLock: false });
      try {
        assert.strictEqual(db.hasTable('b'), false);
        assert.deepStrictEqual(db.getTables(), ['a']);
        await assert.rejects(db.find('b', {}), (e) => isErrno(e, 1146));
        const rows = await db.find('a', {});
        assert.deepStrictEqual(rows.map((r) => r.id), [1]);
      } finally { await db.close(); }
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  // ---------- A9-D#5：无活动事务时 commitTx/rollbackTx 抛 ER_NO_TRANSACTION ----------
  await t('audit9 A9-D#5 未开启事务时 commitTx/rollbackTx 抛 1569 且不置事务状态', async () => {
    const db = new Database(':memory:');
    try {
      for (const op of [() => db.commitTx(), () => db.rollbackTx()]) {
        let err = null;
        try { await op(); } catch (e) { err = e; }
        assert.ok(err, '无事务提交/回滚必须抛错');
        assert.ok(isErrno(err, 1569), `错误码应为 1569，实际 code=${err.code} errno=${err.errno}`);
      }
      assert.strictEqual(db.hasActiveTx(), false);
      assert.strictEqual(db._txId, undefined);
    } finally { await db.close(); }
  });

  // ---------- A9-D#6：legacy 单文件模式关闭 WAL 后 autocommit 立即落快照 ----------
  await t('audit9 A9-D#6 legacy .jsql/.json 关闭 WAL 后未关闭也不丢已提交行', async () => {
    const dir = freshDir('d6');
    try {
      for (const ext of ['.jsql', '.json']) {
        const file = path.join(dir, `db${ext}`);
        const db1 = new Database(file, { wal: false, fileLock: false });
        try {
          await db1.createTable('t', { id: { type: 'integer', primaryKey: true }, v: { type: 'string' } });
          await db1.insert('t', { id: 1, v: 'committed' });
          assert.ok(fs.existsSync(file), `${ext} 快照文件应在 autocommit 后落盘`);
        } finally { await db1.close(); }

        const db2 = new Database(file, { wal: false, fileLock: false });
        try {
          const rows = await db2.find('t', {});
          assert.deepStrictEqual(rows.map((r) => r.v), ['committed']);
        } finally { await db2.close(); }
      }
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  // ---------- A9-D#7：meta.json 损坏兜底重建从超级块读回内嵌 schema ----------
  await t('audit9 A9-D#7 meta.json 损坏恢复后保留主键/必填/类型列定义', async () => {
    const dir = freshDir('d7');
    try {
      let db = new Database(dir, { mode: 'disk', wal: false, fileLock: false });
      await db.createTable('a', {
        id: { type: 'integer', primaryKey: true },
        v: { type: 'string', required: true },
        n: { type: 'integer' },
      });
      await db.insert('a', { id: 1, v: 'alpha', n: 7 });
      await db.close();

      fs.writeFileSync(path.join(dir, 'meta.json'), '{ broken json !!!');

      db = new Database(dir, { mode: 'disk', wal: false, fileLock: false });
      try {
        assert.deepStrictEqual(db.getTables(), ['a']);
        const schema = db.getTableSchema('a');
        assert.ok(schema && schema.id && schema.id.primaryKey, '主键列定义应从超级块读回');
        assert.ok(schema.v && schema.v.required === true, '必填约束应从超级块读回');
        assert.strictEqual(schema.n && schema.n.type, 'integer');
        const rows = await db.find('a', {});
        assert.deepStrictEqual(rows.map((r) => r.id), [1]);
      } finally { await db.close(); }
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
})();
