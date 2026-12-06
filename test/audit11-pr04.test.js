/* audit11 PR04 回归测试：D/01 目录模式懒加载表备份不漏；D/02 未提交 INSERT 不进备份；
   D/03 未提交 DELETE 不从备份消失；D/04 JSON 往返保留复合唯一组；D/05 两条导出口径可配对齐 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('../lib/database.js');
const { executeSQL } = require('../lib/sql.js');
const migrate = require('../lib/migrate.js');

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`ok - ${name}`); }
  catch (e) { failed++; console.error(`not ok - ${name}\n  ${(e && e.message) || e}`); }
}

const mkdir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'a11-pr04-'));
const rmdir = (d) => { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* 忽略 */ } };
const OPTS = { safety: false };
const sql = (db, s) => executeSQL(db, s, OPTS);

(async () => {
  // ---------- D/01 [P1]：目录模式只访问其一，backup() 必须覆盖注册表内全部表 ----------
  await t('audit11 D/01 目录模式未触达表仍进入备份，restore 后两表行数齐全', async () => {
    const dir = mkdir();
    let src = new Database(dir, { mode: 'disk', wal: true, fileLock: false });
    try {
      await src.createTable('a', { id: { type: 'integer', primaryKey: true }, v: { type: 'string' } });
      await src.createTable('b', { id: { type: 'integer', primaryKey: true }, v: { type: 'string' } });
      await src.insert('a', { id: 1, v: 'a-row' });
      await src.insert('b', { id: 1, v: 'b-row' });
      src.save();
      await src.close();

      // 重开后不访问任何表，直接备份
      const reopened = new Database(dir, { mode: 'disk', wal: true, fileLock: false });
      assert.deepStrictEqual(Object.keys(reopened._tables), [], '重开后内存不应预载表');
      const backupPath = path.join(dir, 'backup.json');
      reopened.backup(backupPath);
      const parsed = JSON.parse(fs.readFileSync(backupPath, 'utf8'));
      assert.deepStrictEqual(Object.keys(parsed.tables).sort(), ['a', 'b'], '备份必须含注册表内全部表');
      assert.strictEqual(parsed.tables.a.length, 1);
      assert.strictEqual(parsed.tables.b.length, 1);
      await reopened.close();

      const dst = new Database(':memory:');
      dst.restore(backupPath);
      assert.strictEqual(await dst.count('a'), 1, 'restore 后表 a 行数为 1');
      assert.strictEqual(await dst.count('b'), 1, 'restore 后表 b 行数为 1');
      await dst.close();
    } finally {
      try { await src.close(); } catch { /* 已关闭 */ }
      rmdir(dir);
    }
  });

  // ---------- D/02 [P2]：活动事务未提交 INSERT 不得进入备份/JSON 导出 ----------
  await t('audit11 D/02 未提交 INSERT 不进 backup 与 exportAllToJSON，rollback 后无幽灵行', async () => {
    const src = new Database(':memory:');
    await sql(src, 'CREATE TABLE t (id INT PRIMARY KEY, v TEXT)');
    await sql(src, "INSERT INTO t VALUES (1, 'committed')");

    src.begin();
    await sql(src, "INSERT INTO t VALUES (2, 'tx-ghost-not-committed')");
    assert.strictEqual((await sql(src, 'SELECT id FROM t')).rows.length, 2, '事务内可见未提交行');

    const backupPath = path.join(mkdir(), 'backup-A.json');
    src.backup(backupPath);
    const parsed = JSON.parse(fs.readFileSync(backupPath, 'utf8'));
    assert.deepStrictEqual(parsed.tables.t.map(r => r.id), [1], 'backup 只含已提交行');

    const expAll = await migrate.exportAllToJSON(src);
    assert.deepStrictEqual(expAll.t.rows.map(r => r.id), [1], 'exportAllToJSON 只含已提交行');

    src.rollback();
    const dst = new Database(':memory:');
    dst.restore(backupPath);
    assert.deepStrictEqual((await sql(dst, 'SELECT id, v FROM t')).rows, [[1, 'committed']], '恢复后无幽灵行');
    await dst.close();
    await src.close();
  });

  // ---------- D/03 [P3]：活动事务未提交 DELETE 不得让已提交行从备份消失 ----------
  await t('audit11 D/03 未提交 DELETE 不影响备份视图，rollback 后已提交行仍在', async () => {
    const src = new Database(':memory:');
    await sql(src, 'CREATE TABLE t (id INT PRIMARY KEY, v TEXT)');
    await sql(src, "INSERT INTO t VALUES (1, 'keep')");
    await sql(src, "INSERT INTO t VALUES (2, 'to-delete-in-tx')");

    src.begin();
    await sql(src, 'DELETE FROM t WHERE id = 2');
    assert.strictEqual((await sql(src, 'SELECT id FROM t')).rows.length, 1, '事务内已看不到待删行');

    const backupPath = path.join(mkdir(), 'backup-B.json');
    src.backup(backupPath);
    const parsed = JSON.parse(fs.readFileSync(backupPath, 'utf8'));
    assert.deepStrictEqual(parsed.tables.t.map(r => r.id).sort((a, b) => a - b), [1, 2], '备份视图保留两行已提交数据');
    const expAll = await migrate.exportAllToJSON(src);
    assert.deepStrictEqual(expAll.t.rows.map(r => r.id).sort((a, b) => a - b), [1, 2], '导出视图保留两行已提交数据');

    src.rollback();
    assert.deepStrictEqual((await sql(src, 'SELECT id FROM t')).rows.map(r => r[0]).sort((a, b) => a - b), [1, 2]);
    await src.close();
  });

  // ---------- D/04 [P2]：exportAll→import 往返保留复合唯一组，重复组合键仍被拒 ----------
  await t('audit11 D/04 JSON 往返保留 UNIQUE(x,y)，重复组合键报 1062', async () => {
    const src = new Database(':memory:');
    await sql(src, 'CREATE TABLE cu (x INT, y INT, v TEXT, UNIQUE(x,y))');
    await sql(src, "INSERT INTO cu VALUES (1, 10, 'a')");
    await sql(src, "INSERT INTO cu VALUES (2, 20, 'b')");

    const exp = await migrate.exportAllToJSON(src);
    assert.deepStrictEqual(exp.cu.schema.__uniqueGroups__, [['x', 'y']], '导出 schema 携带复合唯一组');

    const dst = new Database(':memory:');
    const res = await migrate.importFromJSON(dst, exp, { overwrite: true });
    assert.strictEqual(res.inserted, 2);
    const t2 = dst._tables.cu;
    assert.strictEqual(t2._uniqueIndexes.length, 1, '导入后复合唯一索引已重建');

    let dupErr = null;
    try {
      await sql(dst, "INSERT INTO cu VALUES (1, 10, 'dup-combo')");
    } catch (e) { dupErr = e; }
    assert.ok(dupErr, '重复组合键必须被拒绝');
    assert.strictEqual(dupErr.code, 1062, `错误码为 1062，实际 ${dupErr.code || dupErr.message}`);
    assert.strictEqual((await sql(dst, 'SELECT COUNT(*) c FROM cu')).rows[0][0], 2, '重复行未落库');
    await dst.close();
    await src.close();
  });

  // ---------- D/05 [P3]：backup 默认保留软删除行，JSON 导出默认排除；同名选项两条路径均可配 ----------
  await t('audit11 D/05 软删除口径：backup 默认保留/可排除，导出默认排除/可包含', async () => {
    const src = new Database(':memory:');
    await src.createTable('t', {
      id: { type: 'integer', primaryKey: true },
      email: { type: 'string' },
      _softDelete: true
    });
    await src.insert('t', { id: 1, email: 'a@x.com' });
    await src.insert('t', { id: 2, email: 'b@x.com' });
    src.t.removeSoft({ id: 2 });

    const dir = mkdir();
    // backup 默认保留软删除行（历史口径）
    const keepPath = path.join(dir, 'backup-keep.json');
    src.backup(keepPath);
    const keepParsed = JSON.parse(fs.readFileSync(keepPath, 'utf8'));
    assert.strictEqual(keepParsed.tables.t.length, 2, 'backup 默认保留软删除行');
    // backup 显式排除
    const dropPath = path.join(dir, 'backup-drop.json');
    src.backup(dropPath, { includeSoftDeleted: false });
    const dropParsed = JSON.parse(fs.readFileSync(dropPath, 'utf8'));
    assert.deepStrictEqual(dropParsed.tables.t.map(r => r.id), [1], 'backup 传 includeSoftDeleted:false 剔除软删除行');

    // JSON 导出默认排除
    const expDefault = await migrate.exportTableToJSON(src, 't');
    assert.deepStrictEqual(expDefault.rows.map(r => r.id), [1], '导出默认排除软删除行');
    // JSON 导出显式包含
    const expIncluded = await migrate.exportTableToJSON(src, 't', { includeSoftDeleted: true });
    assert.strictEqual(expIncluded.rows.length, 2, '导出传 includeSoftDeleted:true 包含软删除行');

    // 保留口径备份 restore 后存储层仍含被标记行，find 视图不可见
    const dst = new Database(':memory:');
    dst.restore(keepPath);
    assert.strictEqual(await dst.count('t'), 1, 'restore 后可见行为 1');
    assert.strictEqual(dst._tables.t._rows.length, 2, 'restore 后存储层保留被标记行');
    await dst.close();
    await src.close();
    rmdir(dir);
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error('FATAL', e); process.exit(1); });
