/* audit18 PR16 SQL DDL / 索引与视图持久化回归测试
 *
 * R18-01 (P1)：ALTER TABLE RENAME COLUMN 改自增主键列后，后续未指定 id 的 INSERT
 *   仍写旧列名（新行主键 undefined/隐藏旧列）；命名索引登记也未同步，SHOW INDEX 报旧列。
 * R18-02 (P2)：DROP UNIQUE INDEX 后唯一约束仍在（单列/复合，重开后同样）。
 * R18-03 (P2)：目录模式 meta.schema 陈旧导致非唯一显式索引重启丢失；文件快照/备份
 *   不持久化命名索引登记，重启/恢复后 SHOW INDEX 缺显式索引、DROP INDEX 报不存在。
 * R18-04 (P2)：CREATE TABLE 表级命名 KEY/INDEX/UNIQUE KEY 未登记，SHOW INDEX 不显示、
 *   DROP INDEX 报不存在。
 * R18-05 (P2)：SQL CREATE VIEW 与 restore 的视图在重开/重启后丢失（文件/目录语义）。
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Database } = require(path.join('..', 'index.js'));
const { executeSQL } = require(path.join('..', 'lib', 'sql.js'));

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`ok - ${name}`); }
  catch (e) { failed++; console.error(`not ok - ${name}\n  ${(e && e.stack) || e}`); }
}
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jsql-r18-pr16-'));
const cleanup = () => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} };
const q = (db, sql, opts) => executeSQL(db, sql, opts || {}, opts || {});
const rowMap = (r) => r.rows.map(row => [row[2], row[1], row[4]]);
const showIndex = async (db, tbl) => rowMap(await q(db, `SHOW INDEX FROM ${tbl}`));
const indexNames = async (db, tbl) => (await showIndex(db, tbl)).map(r => r[0]);

(async () => {
  await t('R18-01 RENAME COLUMN 自增主键后新行主键正确且索引登记同步', async () => {
    const db = new Database(':memory:');
    await q(db, 'CREATE TABLE t(id INT PRIMARY KEY AUTO_INCREMENT, v TEXT)');
    await q(db, 'CREATE INDEX ix_id ON t(id)');
    await q(db, "INSERT INTO t(v) VALUES ('a')");
    await q(db, 'ALTER TABLE t RENAME COLUMN id TO uid');
    await q(db, "INSERT INTO t(v) VALUES ('b')");
    await q(db, "INSERT INTO t(v) VALUES ('c')");
    assert.deepStrictEqual(await q(db, 'SELECT uid, v FROM t ORDER BY uid').then(r => r.rows), [[1, 'a'], [2, 'b'], [3, 'c']]);
    const idx = await showIndex(db, 't');
    assert.ok(idx.some(x => x[0] === 'ix_id' && x[2] === 'uid'), `SHOW INDEX 应显示 ix_id(uid): ${JSON.stringify(idx)}`);
    const dropped = await q(db, 'DROP INDEX ix_id ON t', { allowWrites: true });
    assert.strictEqual(dropped.ok, true);
    assert.ok(!(await indexNames(db, 't')).includes('ix_id'));
    db.close();
  });

  await t('R18-01 文件模式 RENAME COLUMN 后重启仍保留正确自增主键与映射', async () => {
    const file = path.join(tmp, 'rename.json');
    let db = new Database(file);
    await q(db, 'CREATE TABLE t(id INT PRIMARY KEY AUTO_INCREMENT, v TEXT)');
    await q(db, "INSERT INTO t(v) VALUES ('a')");
    await q(db, 'ALTER TABLE t RENAME COLUMN id TO new_id');
    await q(db, "INSERT INTO t(v) VALUES ('b')");
    await db.close();
    db = new Database(file);
    assert.deepStrictEqual(await q(db, 'SELECT new_id, v FROM t ORDER BY new_id').then(r => r.rows), [[1, 'a'], [2, 'b']]);
    await q(db, "INSERT INTO t(v) VALUES ('c')");
    assert.strictEqual((await q(db, 'SELECT MAX(new_id) AS m FROM t')).rows[0][0], 3);
    db.close();
  });

  await t('R18-02 DROP UNIQUE INDEX 单列/复合均撤销唯一约束', async () => {
    const db = new Database(':memory:');
    await q(db, 'CREATE TABLE t(id INT PRIMARY KEY, v TEXT, a TEXT, b TEXT)');
    await q(db, 'CREATE UNIQUE INDEX ix_v ON t(v)');
    await q(db, 'CREATE UNIQUE INDEX ix_ab ON t(a, b)');
    await q(db, "INSERT INTO t VALUES (1, 'x', 'a', 'b')");
    await q(db, 'DROP INDEX ix_v ON t', { allowWrites: true });
    await q(db, "INSERT INTO t VALUES (2, 'x', 'c', 'd')");
    await q(db, 'DROP INDEX ix_ab ON t', { allowWrites: true });
    await q(db, "INSERT INTO t VALUES (3, 'y', 'a', 'b')");
    const names = await indexNames(db, 't');
    assert.ok(!names.includes('ix_v') && !names.includes('ix_ab'), JSON.stringify(names));
    db.close();
  });

  await t('R18-02 文件名/去重后 DROP UNIQUE INDEX 仍撤销唯一约束', async () => {
    const file = path.join(tmp, 'dropuniq.json');
    let db = new Database(file);
    await q(db, 'CREATE TABLE t(id INT PRIMARY KEY, v TEXT, a TEXT, b TEXT)');
    await q(db, 'CREATE UNIQUE INDEX ix_ab ON t(a, b)');
    await q(db, "INSERT INTO t VALUES (1, 'x', 'a', 'b')");
    await db.close();
    db = new Database(file);
    const names = await indexNames(db, 't');
    assert.ok(names.includes('ix_ab'), JSON.stringify(names));
    await q(db, 'DROP INDEX ix_ab ON t', { allowWrites: true });
    await q(db, "INSERT INTO t VALUES (2, 'y', 'a', 'b')");
    await db.close();
    db = new Database(file);
    assert.ok(!(await indexNames(db, 't')).includes('ix_ab'));
    db.close();
  });

  await t('R18-03 目录模式重启保留非唯一显式索引与命名登记', async () => {
    const dir = path.join(tmp, 'dir-index');
    let db = new Database(dir, { mode: 'disk' });
    await q(db, 'CREATE TABLE t(id INT PRIMARY KEY, v TEXT)');
    await q(db, 'CREATE INDEX ix_v ON t(v)');
    await q(db, 'CREATE UNIQUE INDEX ix_u ON t(id, v)');
    await q(db, "INSERT INTO t VALUES (1, 'a')");
    await db.close();
    db = new Database(dir, { mode: 'disk' });
    const names = await indexNames(db, 't');
    assert.ok(names.includes('ix_v') && names.includes('ix_u'), JSON.stringify(names));
    assert.strictEqual((await q(db, 'DROP INDEX ix_v ON t', { allowWrites: true })).ok, true);
    assert.strictEqual((await q(db, 'DROP INDEX ix_u ON t', { allowWrites: true })).ok, true);
    await db.close();
    db = new Database(dir, { mode: 'disk' });
    assert.ok(!(await indexNames(db, 't')).some(n => n === 'ix_v' || n === 'ix_u'));
    db.close();
  });

  await t('R18-03 文件快照与 backup/restore 保留命名索引登记', async () => {
    const file = path.join(tmp, 'reg.json');
    const bak = path.join(tmp, 'reg.bak');
    let db = new Database(file);
    await q(db, 'CREATE TABLE t(id INT PRIMARY KEY, v TEXT)');
    await q(db, 'CREATE UNIQUE INDEX ix_v ON t(v)');
    await q(db, "INSERT INTO t VALUES (1, 'a')");
    await db.close();
    db = new Database(file);
    assert.ok((await indexNames(db, 't')).includes('ix_v'));
    await db.backup(bak);
    await db.close();
    db = new Database(path.join(tmp, 'restored.json'));
    await db.restore(bak);
    assert.ok((await indexNames(db, 't')).includes('ix_v'));
    assert.strictEqual((await q(db, 'DROP INDEX ix_v ON t', { allowWrites: true })).ok, true);
    await q(db, "INSERT INTO t VALUES (2, 'a')");
    db.close();
  });

  await t('R18-04 CREATE TABLE 表级命名 INDEX/UNIQUE KEY 可显示、可删除', async () => {
    const db = new Database(':memory:');
    await q(db, 'CREATE TABLE t(id INT PRIMARY KEY, v TEXT, w TEXT, INDEX idx_v (v), UNIQUE KEY uq_w (w))');
    let names = await indexNames(db, 't');
    assert.ok(names.includes('idx_v') && names.includes('uq_w'), JSON.stringify(names));
    await q(db, "INSERT INTO t VALUES (1, 'a', 'x')");
    await assert.rejects(() => q(db, "INSERT INTO t VALUES (2, 'b', 'x')"), /Duplicate|UNIQUE|1062/i);
    assert.strictEqual((await q(db, 'DROP INDEX idx_v ON t', { allowWrites: true })).ok, true);
    assert.strictEqual((await q(db, 'DROP INDEX uq_w ON t', { allowWrites: true })).ok, true);
    await q(db, "INSERT INTO t VALUES (2, 'b', 'x')");
    names = await indexNames(db, 't');
    assert.ok(!names.includes('idx_v') && !names.includes('uq_w'), JSON.stringify(names));
    db.close();
  });

  await t('R18-04 复合表级 UNIQUE KEY 删除后撤销唯一组', async () => {
    const db = new Database(':memory:');
    await q(db, 'CREATE TABLE t(id INT PRIMARY KEY, a TEXT, b TEXT, UNIQUE KEY uq_ab (a, b))');
    await q(db, "INSERT INTO t VALUES (1, 'x', 'y')");
    await q(db, 'DROP INDEX uq_ab ON t', { allowWrites: true });
    await q(db, "INSERT INTO t VALUES (2, 'x', 'y')");
    assert.strictEqual((await q(db, 'SELECT COUNT(*) FROM t')).rows[0][0], 2);
    db.close();
  });

  await t('R18-05 SQL 视图在文件/目录重开与 restore 后保留', async () => {
    for (const [label, make, target] of [
      ['legacy', (p) => new Database(p), path.join(tmp, 'view.json')],
      ['disk', (p) => new Database(p, { mode: 'disk' }), path.join(tmp, 'view-dir')]
    ]) {
      let db = make(target);
      await q(db, 'CREATE TABLE t(id INT PRIMARY KEY, v TEXT)');
      await q(db, "INSERT INTO t VALUES (1, 'a')");
      await q(db, 'CREATE VIEW vv AS SELECT id, v FROM t');
      assert.deepStrictEqual(await q(db, 'SELECT * FROM vv').then(r => r.rows), [[1, 'a']], label);
      await db.close();
      db = make(target);
      assert.ok(db.getViews().includes('vv'), `${label} reopen views=${db.getViews()}`);
      assert.deepStrictEqual(await q(db, 'SELECT * FROM vv').then(r => r.rows), [[1, 'a']], label);
      await q(db, 'DROP VIEW vv');
      await db.close();
      db = make(target);
      assert.ok(!db.getViews().includes('vv'), `${label} drop persisted: ${db.getViews()}`);
      db.close();
    }
    const bak = path.join(tmp, 'views.bak');
    const restoreTarget = path.join(tmp, 'view-restore.json');
    let src = new Database(':memory:');
    await q(src, 'CREATE TABLE t(id INT PRIMARY KEY, v TEXT)');
    await q(src, "INSERT INTO t VALUES (7, 'z')");
    await q(src, 'CREATE VIEW fresh AS SELECT id FROM t');
    await src.backup(bak);
    src.close();
    let dst = new Database(restoreTarget);
    await dst.restore(bak);
    await dst.close();
    dst = new Database(restoreTarget);
    assert.ok(dst.getViews().includes('fresh'), `restore reopen views=${dst.getViews()}`);
    assert.deepStrictEqual(await q(dst, 'SELECT * FROM fresh').then(r => r.rows), [[7]]);
    dst.close();
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  cleanup();
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error('FATAL', e); cleanup(); process.exit(1); });
