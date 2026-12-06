/* audit11 pr05 回归测试：audit11 B/06–B/09（ALTER 运维与残留清理组）
 * 经公共 API（Database / executeSQL）断言外部可观测行为：
 *  - B/06 数据路径不可写/被普通文件占用时，构造期预检并抛带路径建议的错误；
 *  - B/07 DROP TABLE 清理 _indexRegistry 索引名登记；
 *  - B/08 父表被引用列 RENAME COLUMN 级联更新子表外键 refField；
 *  - B/09 ADD COLUMN 带 CHECK 校验存量（回填默认值）行，违规拒绝。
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
const mkdir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'a11-pr05-'));
const rmdir = (d) => { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* 忽略 */ } };

(async () => {
  // ---------- B/06：路径挂在普通文件下，构造期即抛带路径与修复建议的错误 ----------
  await t('audit11 B/06 数据路径被普通文件占用时构造期拒绝并给出可操作提示', async () => {
    const dir = mkdir();
    const f = path.join(dir, 'afile');
    fs.writeFileSync(f, 'x');
    let threw = null;
    try { new Database(path.join(f, 'sub'), { mode: 'disk' }); }
    catch (e) { threw = e; }
    assert(threw, '路径被普通文件占用时构造期必须抛错');
    assert.strictEqual(threw.code, 'ENOTDIR', '保留底层 errno 便于排障');
    assert(threw.message.includes(f), '错误信息带上数据路径');
    assert(/permission|regular file|dataDir|filePath/i.test(threw.message),
      '错误信息指向可改的权限/路径参数');
    rmdir(dir);
  });

  // ---------- B/06：预检不误伤健康可写路径，重开后数据一致 ----------
  await t('audit11 B/06 可写路径构造与重开正常，预检不拦截健康库', async () => {
    const dir = mkdir();
    const file = path.join(dir, 'db.json');
    let db = new Database(file);
    await db.createTable('t', { id: { type: 'integer', primaryKey: true, autoIncrement: true }, name: { type: 'string' } });
    await db.insert('t', { name: 'a' });
    await db.close();
    db = new Database(file);
    const rows = db._tables['t']._rows;
    assert.strictEqual(rows.length, 1);
    assert.strictEqual(rows[0].name, 'a');
    await db.close();
    rmdir(dir);
  });

  // ---------- B/07：DROP TABLE 清索引登记，重建后 DROP INDEX 报索引不存在 ----------
  await t('audit11 B/07 删表清退 _indexRegistry，幽灵登记不再反查旧表', async () => {
    const db = new Database(':memory:');
    await db.createTable('t', { id: { type: 'integer', primaryKey: true, autoIncrement: true }, code: { type: 'string' } });
    await db.insert('t', { code: 'a' });
    await db.query('CREATE INDEX idx_code ON t(code)');
    await db.dropTable('t');
    assert.strictEqual([...(db._indexRegistry || [])].length, 0, '删表后索引名登记已清空');
    await db.createTable('t', { id: { type: 'integer', primaryKey: true, autoIncrement: true }, code: { type: 'string' } });
    const r = await exec(db, 'DROP INDEX idx_code');
    assert(isErr(r), '新表上不存在旧索引名，DROP INDEX 必须报错');
    assert(/does not exist/i.test(r.__error.message), '报错为「索引不存在」而非笼统 not supported');
    await db.close();
  });

  // ---------- B/07：重启后登记表为空，不留跨表幽灵条目 ----------
  await t('audit11 B/07 删表重开后索引登记为空，按名删索引仍报不存在', async () => {
    const dir = mkdir();
    const file = path.join(dir, 'db.json');
    let db = new Database(file);
    await db.createTable('t', { id: { type: 'integer', primaryKey: true, autoIncrement: true }, code: { type: 'string' } });
    await db.insert('t', { code: 'a' });
    await db.query('CREATE INDEX idx_code ON t(code)');
    await db.dropTable('t');
    await db.close();
    db = new Database(file);
    assert.strictEqual([...(db._indexRegistry || [])].length, 0, '重开后登记为空');
    await db.createTable('t', { id: { type: 'integer', primaryKey: true, autoIncrement: true }, code: { type: 'string' } });
    const r = await exec(db, 'DROP INDEX idx_code');
    assert(isErr(r) && /does not exist/i.test(r.__error.message), '重开后删旧索引名仍报不存在');
    await db.close();
    rmdir(dir);
  });

  // ---------- B/08：父表列改名级联更新子表外键 refField ----------
  await t('audit11 B/08 父表列改名后子表外键 refField 同步，合法子行可插入', async () => {
    const db = new Database(':memory:');
    await db.createTable('parent', { pid: { type: 'integer', primaryKey: true }, pname: { type: 'string' } });
    await db.createTable('child', { cid: { type: 'integer', primaryKey: true }, ref: { type: 'integer', foreignKey: { table: 'parent', field: 'pid' } } });
    await db.insert('parent', { pid: 1, pname: 'P' });
    await db.query('ALTER TABLE parent RENAME COLUMN pid TO parent_id');
    const fk = db._tables['child']._foreignKeys[0];
    assert.strictEqual(fk.refField, 'parent_id', '子表外键 refField 已级联改名');
    let childInserted = false;
    try { await db.insert('child', { cid: 1, ref: 1 }); childInserted = true; }
    catch (e) { assert.fail('合法引用不应被外键校验拦截: ' + e.message); }
    assert(childInserted);
    await db.close();
  });

  // ---------- B/08：重启后 refField 不回退到旧列名 ----------
  await t('audit11 B/08 改名后的外键引用重开后仍指向新列名', async () => {
    const dir = mkdir();
    const file = path.join(dir, 'db.json');
    let db = new Database(file);
    await db.createTable('parent', { pid: { type: 'integer', primaryKey: true }, pname: { type: 'string' } });
    await db.createTable('child', { cid: { type: 'integer', primaryKey: true }, ref: { type: 'integer', foreignKey: { table: 'parent', field: 'pid' } } });
    await db.insert('parent', { pid: 1, pname: 'P' });
    await db.query('ALTER TABLE parent RENAME COLUMN pid TO parent_id');
    await db.close();
    db = new Database(file);
    const fk = db._tables['child']._foreignKeys[0];
    assert.strictEqual(fk.refField, 'parent_id', '重开后 refField 不回退旧列名');
    await db.insert('child', { cid: 1, ref: 1 });
    await db.close();
    rmdir(dir);
  });

  // ---------- B/09：加列带 CHECK 遇违规默认值拒绝，不留半变更 ----------
  await t('audit11 B/09 ADD COLUMN 带 CHECK 遇违规存量默认值报 3819', async () => {
    const db = new Database(':memory:');
    await db.createTable('t', { id: { type: 'integer', primaryKey: true, autoIncrement: true }, name: { type: 'string' } });
    await db.insert('t', { name: 'a' });
    const r = await exec(db, "ALTER TABLE t ADD COLUMN age INT CHECK (age > 0) DEFAULT -5");
    assert(isErr(r), '违反 CHECK 的存量默认值必须拒绝');
    assert.strictEqual(r.__error.code, 3819, 'ER_CHECK_CONSTRAINT = 3819');
    const t = db._tables['t'];
    assert(!('age' in t._schema), '拒绝后新列未登记');
    assert.strictEqual(t._rows[0].age, undefined, '报错后存量行未被回填违规值');
    await db.close();
  });

  // ---------- B/09：拒绝的加列重启后未落库；合规默认值可正常加列 ----------
  await t('audit11 B/09 违规加列重开后未落库，合规 CHECK 加列成功', async () => {
    const dir = mkdir();
    const file = path.join(dir, 'db.json');
    let db = new Database(file);
    await db.createTable('t', { id: { type: 'integer', primaryKey: true, autoIncrement: true }, name: { type: 'string' } });
    await db.insert('t', { name: 'a' });
    const bad = await exec(db, "ALTER TABLE t ADD COLUMN age INT CHECK (age > 0) DEFAULT -5");
    assert(isErr(bad), '违规 DDL 应先拒绝');
    await db.close();
    db = new Database(file);
    assert(!('age' in db._tables['t']._schema), '重开后违规列未落库');
    const ok = await exec(db, "ALTER TABLE t ADD COLUMN age INT CHECK (age > 0) DEFAULT 5");
    assert(!isErr(ok), '合规默认值加列不应报错: ' + (isErr(ok) && ok.__error.message));
    assert.strictEqual(db._tables['t']._rows[0].age, 5);
    await db.close();
    rmdir(dir);
  });

  console.log(`\n=== pass ${passed}  fail ${failed} ===`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
