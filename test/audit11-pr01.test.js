/* audit11 pr01 回归测试：audit11 B/01–B/05（ALTER 一致性组）
 * 经公共 API（executeSQL / Database）断言外部可观测行为：
 *  - B/01 MODIFY/CHANGE 改类型按新定义转换/校验存量行，不可转换拒绝；
 *  - B/02 收紧 NOT NULL 扫描存量 NULL，违规拒绝；
 *  - B/03 SQL DROP COLUMN 走表层清理，无残留登记、无幽灵列；
 *  - B/04 ADD PRIMARY KEY 校验存量重复/NULL；
 *  - B/05 ADD COLUMN ... UNIQUE 回填后查重。
 * 拒绝路径在抛错后不留半变更状态（schema/行原样）；部分用例 close → 新进程重开复核一致性。
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Database } = require('../index.js');
const { executeSQL } = require('../lib/sql.js');

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`ok - ${name}`); }
  catch (e) { failed++; console.error(`not ok - ${name}\n  ${e && e.message}`); }
}

const OPTS = { safety: false };
async function exec(db, sql) {
  try { return await executeSQL(db, sql, [], OPTS); }
  catch (e) { return { __error: e }; }
}
const isErr = (r) => r && r.__error;
const mkdir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'a11-pr01-'));
const rmdir = (d) => { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* 忽略 */ } };

(async () => {
  // ---------- B/01：改类型遇不可转换存量值拒绝 1292，报错后 schema/行原样 ----------
  await t('audit11 B/01 MODIFY 为 INT 遇不可转换字符串报 1292，半变更不留存', async () => {
    const db = new Database(':memory:');
    await exec(db, 'CREATE TABLE t(id INT, v TEXT)');
    await exec(db, "INSERT INTO t VALUES (1,'abc')");
    await exec(db, "INSERT INTO t VALUES (2,'42')");
    const r = await exec(db, 'ALTER TABLE t MODIFY COLUMN v INT');
    assert(isErr(r), '不可转换存量值上改类型必须报错');
    assert.strictEqual(r.__error.code, 1292, 'ER_TRUNCATED_WRONG_VALUE = 1292');
    const t = db._tables['t'];
    assert.strictEqual(t._schema.v.type, 'string', '拒绝后列定义仍为原类型');
    assert.strictEqual(t._rows[0].v, 'abc', '报错后错类型行原样保留');
    await db.close();
  });

  // ---------- B/01：可转换值按新类型归一，重启后类型与聚合一致 ----------
  await t('audit11 B/01 可转换字符串归一为整数，重开后仍是数值并参与聚合', async () => {
    const dir = mkdir();
    const file = path.join(dir, 'db.json');
    let db = new Database(file);
    await exec(db, 'CREATE TABLE t(id INT, v TEXT)');
    await exec(db, "INSERT INTO t VALUES (1,'42')");
    const r = await exec(db, 'ALTER TABLE t MODIFY COLUMN v INT');
    assert(!isErr(r), '可转换值的类型迁移不应报错: ' + (isErr(r) && r.__error.message));
    await db.close();
    db = new Database(file);
    const t = db._tables['t'];
    assert.strictEqual(t._rows[0].v, 42, '重开后 v 已归一为整数 42');
    const agg = (await exec(db, 'SELECT SUM(v) s FROM t')).rows;
    assert.strictEqual(agg[0][0], 42, '整数列聚合得到 42');
    await db.close();
    rmdir(dir);
  });

  // ---------- B/02：收紧 NOT NULL 遇存量 NULL 拒绝 1048，报错后原样 ----------
  await t('audit11 B/02 MODIFY 为 NOT NULL 遇存量 NULL 报 1048，约束不半挂', async () => {
    const db = new Database(':memory:');
    await exec(db, 'CREATE TABLE t(id INT, v TEXT)');
    await exec(db, "INSERT INTO t VALUES (1,'a')");
    await exec(db, 'INSERT INTO t VALUES (2,NULL)');
    const r = await exec(db, 'ALTER TABLE t MODIFY COLUMN v TEXT NOT NULL');
    assert(isErr(r), '存量 NULL 上收紧 NOT NULL 必须报错');
    assert.strictEqual(r.__error.code, 1048, 'ER_BAD_NULL_ERROR = 1048');
    const t = db._tables['t'];
    assert(!t._schema.v.required, '拒绝后列定义未挂 required');
    assert.strictEqual(t._rows[1].v, null, '报错后存量 NULL 原样保留');
    await db.close();
  });

  // ---------- B/02：失败的 NOT NULL DDL 重启后仍未生效，NULL 行仍在 ----------
  await t('audit11 B/02 拒绝的 NOT NULL 变更重开后未落库，存量 NULL 依旧可见', async () => {
    const dir = mkdir();
    const file = path.join(dir, 'db.json');
    let db = new Database(file);
    await exec(db, 'CREATE TABLE t(id INT, v TEXT)');
    await exec(db, 'INSERT INTO t VALUES (1,NULL)');
    const r = await exec(db, 'ALTER TABLE t MODIFY COLUMN v TEXT NOT NULL');
    assert(isErr(r), '应先在首会话拒绝');
    await db.close();
    db = new Database(file);
    const t = db._tables['t'];
    assert(!t._schema.v.required, '重开后列定义仍非 NOT NULL');
    assert.strictEqual(t._rows[0].v, null, '重开后存量 NULL 仍在');
    await db.close();
    rmdir(dir);
  });

  // ---------- B/03：SQL DROP COLUMN 清退默认值/索引/CHECK，新行无幽灵字段 ----------
  await t('audit11 B/03 DROP COLUMN 清理默认值/二级索引/CHECK，新插入无幽灵字段', async () => {
    const db = new Database(':memory:');
    await db.createTable('t', {
      id: { type: 'integer', primaryKey: true, autoIncrement: true },
      name: { type: 'string' },
      age: { type: 'integer', check: 'age > 0' }
    });
    await exec(db, 'INSERT INTO t VALUES (1,\'a\',10)');
    await exec(db, 'CREATE INDEX idx_age ON t(age)');
    await exec(db, "ALTER TABLE t ADD COLUMN nick TEXT DEFAULT 'x'");
    await exec(db, 'ALTER TABLE t DROP COLUMN age');
    await exec(db, 'ALTER TABLE t DROP COLUMN nick');
    const t = db._tables['t'];
    assert.deepStrictEqual(Object.keys(t._schema).sort(), ['id', 'name']);
    assert.deepStrictEqual(t._defaults, {}, '默认值登记已清退');
    assert.deepStrictEqual(Object.keys(t._indexes), [], '二级索引登记已清退');
    assert.deepStrictEqual(t._checkConstraints.map(c => c.field), [], 'CHECK 登记已清退');
    const persisted = t._persistedSchema();
    assert(!('age' in persisted), '落盘 schema 不含已删列 age');
    assert(!('__indexes__' in persisted), '落盘 schema 无 __indexes__ 幽灵条目');
    await exec(db, "INSERT INTO t(name) VALUES ('b')");
    const rows = t._rows;
    assert.deepStrictEqual(Object.keys(rows[1]).sort(), ['id', 'name'], '新行不挂幽灵 nick 字段');
    await db.close();
  });

  // ---------- B/03：重启后残留登记不复现，新行依旧干净 ----------
  await t('audit11 B/03 删列后重开无残留索引/默认值，插入行不含幽灵字段', async () => {
    const dir = mkdir();
    const file = path.join(dir, 'db.json');
    let db = new Database(file);
    await db.createTable('t', {
      id: { type: 'integer', primaryKey: true, autoIncrement: true },
      name: { type: 'string' },
      age: { type: 'integer', check: 'age > 0' }
    });
    await exec(db, 'INSERT INTO t VALUES (1,\'a\',10)');
    await exec(db, 'CREATE INDEX idx_age ON t(age)');
    await exec(db, "ALTER TABLE t ADD COLUMN nick TEXT DEFAULT 'x'");
    await exec(db, 'ALTER TABLE t DROP COLUMN age');
    await exec(db, 'ALTER TABLE t DROP COLUMN nick');
    await db.close();
    db = new Database(file);
    const t = db._tables['t'];
    assert.deepStrictEqual(Object.keys(t._schema).sort(), ['id', 'name']);
    assert.deepStrictEqual(t._defaults, {}, '重开后默认值登记为空');
    assert.deepStrictEqual(Object.keys(t._indexes), [], '重开后索引登记为空');
    await exec(db, "INSERT INTO t(name) VALUES ('b')");
    assert.deepStrictEqual(Object.keys(t._rows[1]).sort(), ['id', 'name']);
    await db.close();
    rmdir(dir);
  });

  // ---------- B/04：ADD PRIMARY KEY 遇存量重复值拒绝 1062 ----------
  await t('audit11 B/04 ADD PRIMARY KEY 遇重复存量键报 1062，主键不半挂', async () => {
    const db = new Database(':memory:');
    await exec(db, 'CREATE TABLE t(id INT, name TEXT)');
    await exec(db, "INSERT INTO t VALUES (1,'a')");
    await exec(db, "INSERT INTO t VALUES (1,'b')");
    await exec(db, "INSERT INTO t VALUES (NULL,'c')");
    const r = await exec(db, 'ALTER TABLE t ADD PRIMARY KEY (id)');
    assert(isErr(r), '重复存量键上加主键必须报错');
    assert.strictEqual(r.__error.code, 1062, 'ER_DUP_ENTRY = 1062');
    const t = db._tables['t'];
    assert(!t._primaryKey, '拒绝后主键未挂上');
    assert.strictEqual(t._rows.length, 3, '报错后三行原样保留');
    await db.close();
  });

  // ---------- B/04：ADD PRIMARY KEY 遇存量 NULL 拒绝 1048 ----------
  await t('audit11 B/04 ADD PRIMARY KEY 遇存量 NULL 报 1048', async () => {
    const db = new Database(':memory:');
    await exec(db, 'CREATE TABLE t(id INT, name TEXT)');
    await exec(db, "INSERT INTO t VALUES (1,'a')");
    await exec(db, 'INSERT INTO t VALUES (NULL,\'c\')');
    const r = await exec(db, 'ALTER TABLE t ADD PRIMARY KEY (id)');
    assert(isErr(r), 'NULL 存量行上加主键必须报错');
    assert.strictEqual(r.__error.code, 1048, 'ER_BAD_NULL_ERROR = 1048');
    await db.close();
  });

  // ---------- B/04：失败的加主键重启后仍被拒，重复行未被改写 ----------
  await t('audit11 B/04 拒绝的加主键重开后仍不挂主键，存量行原样', async () => {
    const dir = mkdir();
    const file = path.join(dir, 'db.json');
    let db = new Database(file);
    await exec(db, 'CREATE TABLE t(id INT, name TEXT)');
    await exec(db, "INSERT INTO t VALUES (1,'a')");
    await exec(db, "INSERT INTO t VALUES (1,'b')");
    const r = await exec(db, 'ALTER TABLE t ADD PRIMARY KEY (id)');
    assert(isErr(r), '首会话应拒绝');
    await db.close();
    db = new Database(file);
    const t = db._tables['t'];
    assert(!t._primaryKey, '重开后未挂主键');
    const rows = (await exec(db, 'SELECT * FROM t')).rows;
    assert.strictEqual(rows.length, 2, '两行重复数据原样保留');
    await db.close();
    rmdir(dir);
  });

  // ---------- B/05：ADD COLUMN ... UNIQUE 遇重复回填默认值拒绝 1062 ----------
  await t('audit11 B/05 加唯一列遇重复默认值报 1062，列定义不半挂', async () => {
    const db = new Database(':memory:');
    await exec(db, 'CREATE TABLE t(id INT, name TEXT)');
    await exec(db, "INSERT INTO t VALUES (1,'a')");
    await exec(db, "INSERT INTO t VALUES (2,'b')");
    const r = await exec(db, "ALTER TABLE t ADD COLUMN code TEXT UNIQUE DEFAULT 'x'");
    assert(isErr(r), '重复回填默认值上加唯一列必须报错');
    assert.strictEqual(r.__error.code, 1062, 'ER_DUP_ENTRY = 1062');
    const t = db._tables['t'];
    assert(!('code' in t._schema), '拒绝后新列未登记');
    assert.strictEqual(t._rows[0].code, undefined, '报错后存量行未被回填幽灵值');
    await db.close();
  });

  console.log(`\n=== pass ${passed}  fail ${failed} ===`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
