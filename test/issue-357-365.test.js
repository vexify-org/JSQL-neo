const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { Database, WebUI } = require('../index.js');
const { importFromCSV } = require('../lib/migrate.js');

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`ok - ${name}`); }
  catch (e) { failed++; console.error(`not ok - ${name}\n  ${e && e.message}`); }
}

(async () => {
  // #357：RENAME COLUMN 后 CHECK 表达式必须跟着改列名，且仍然生效
  await t('#357 RENAME COLUMN 后 CHECK 继续生效', async () => {
    const db = new Database(':memory:');
    await db.query('CREATE TABLE t1 (a INT CHECK (a > 0))', { safety: false });
    await db.query('ALTER TABLE t1 RENAME COLUMN a TO b', { safety: false });
    const def = db._tables.t1._schema.b;
    assert.ok(def && def.checkSql === 'b > 0', `checkSql 应为 b > 0，实际 ${def && def.checkSql}`);
    assert.strictEqual(db._tables.t1._checkConstraints[0].field, 'b');
    await assert.rejects(
      () => db.query('INSERT INTO t1 (b) VALUES (-5)', { safety: false }),
      /Check constraint/);
    const ok = await db.query('INSERT INTO t1 (b) VALUES (5)', { safety: false });
    assert.strictEqual(ok.affectedRows, 1);
    await db.close();
  });

  // #358：RENAME TABLE 后索引登记表指向新表名，DROP INDEX 仍可反查
  await t('#358 RENAME TABLE 同步索引登记表', async () => {
    const db = new Database(':memory:');
    await db.query('CREATE TABLE t3 (id INT PRIMARY KEY, v INT)', { safety: false });
    await db.query('CREATE INDEX idx_v ON t3(v)', { safety: false });
    assert.strictEqual(db._indexRegistry.get('idx_v').table, 't3');
    await db.query('ALTER TABLE t3 RENAME TO t3n', { safety: false });
    assert.strictEqual(db._indexRegistry.get('idx_v').table, 't3n');
    await db.query('DROP INDEX idx_v', { safety: false });
    assert.strictEqual(db._indexRegistry.has('idx_v'), false);
    assert.deepStrictEqual(Object.keys(db._tables.t3n._indexes), []);
    await db.close();
  });

  // #359：MODIFY COLUMN 去掉 DEFAULT 后旧默认值不得残留
  await t('#359 MODIFY COLUMN 清除旧 DEFAULT', async () => {
    const db = new Database(':memory:');
    await db.query('CREATE TABLE t2 (id INT PRIMARY KEY, a INT DEFAULT 7)', { safety: false });
    await db.query('INSERT INTO t2 (id) VALUES (1)', { safety: false });
    assert.deepStrictEqual((await db.query('SELECT a FROM t2', { safety: false })).rows, [[7]]);
    await db.query('ALTER TABLE t2 MODIFY a INT', { safety: false });
    await db.query('INSERT INTO t2 (id) VALUES (2)', { safety: false });
    const rows = (await db.query('SELECT id, a FROM t2 ORDER BY id', { safety: false })).rows;
    assert.deepStrictEqual(rows[0], [1, 7]);
    assert.strictEqual(rows[1][0], 2);
    assert.ok(rows[1][1] == null, `第二行 a 应为空，实际 ${rows[1][1]}`);
    await db.close();
  });

  // #362：CSV 行宽与表头不一致必须给出 warnings，strictRows 直接中止
  await t('#362 CSV 行宽不一致产出 warnings', async () => {
    const db = new Database(':memory:');
    await db.query('CREATE TABLE c (id INT PRIMARY KEY, s TEXT)', { safety: false });
    const csv = 'id,s\n1,a\n2,b,extra\n3\n';
    const r = await importFromCSV(db, 'c', csv);
    assert.strictEqual(r.warnings.length, 2);
    assert.deepStrictEqual(r.warnings[0], { row: 3, kind: 'extra', count: 1, expected: 2, actual: 3 });
    assert.deepStrictEqual(r.warnings[1], { row: 4, kind: 'missing', count: 1, expected: 2, actual: 1 });
    await assert.rejects(() => importFromCSV(db, 'c', csv, { strictRows: true }), /expected 2 fields, got 3/);
    const clean = await importFromCSV(db, 'c', 'id,s\n9,z\n');
    assert.strictEqual(clean.warnings, undefined);
    await db.close();
  });

  // #365：WebUI /api/databases 的表数必须来自真实 schema
  await t('#365 listDatabases 表数不再用引号估算', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsql-ui-'));
    const seed = new Database(path.join(dir, 'one.json'));
    await seed.createTable('only', { id: { type: 'integer', primaryKey: true } });
    await seed.close();
    const ui = new WebUI({ dataDir: dir, noAuth: true });
    const list = ui.listDatabases();
    assert.deepStrictEqual(list, [{ name: 'one', tables: 1 }]);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  // audit7 H6-42：全新库首次 migrate() 必须建表并把版本写入 __meta__，
  // _setCurrentVersion 此前未 await 异步 createTable，__meta__ 未注册即读 upsert 必崩。
  await t('audit7 H6-42 全新库首次 migrate() 建表并写入版本', async () => {
    const db = new Database(':memory:');
    db.addMigration({ version: 1, up: d => { d.createTable('m1', { a: { type: 'integer' } }); }, down: () => {} });
    await db.migrate();
    assert.strictEqual(db._getCurrentVersion(), 1);
    const tables = await db.getTables();
    assert.ok(tables.includes('m1'), `应包含迁移表 m1，实际 ${JSON.stringify(tables)}`);
    // __meta__ 是内部迁移记账表，不进入用户侧 getTables()；内部注册表仍须存在。
    assert.ok(!tables.includes('__meta__'), `getTables 不应泄漏 __meta__，实际 ${JSON.stringify(tables)}`);
    assert.ok(db._tables['__meta__'], '内部注册表仍应登记 __meta__');
    await db.close();
  });

  // audit7 H6-43：RFC 4180 下双引号只有在字段起始位置才是引号元字符；
  // 字段中段的 `"` 应作为普通字符保留，不得吞掉后续分隔符/换行。
  await t('audit7 H6-43 字段中段的双引号按普通字符保留', async () => {
    const db = new Database(':memory:');
    const csv = 'a,b\nx"y,z\n"q""quoted",w\n';
    assert.deepStrictEqual(db._parseCSV(csv, ','), [['a', 'b'], ['x"y', 'z'], ['q"quoted', 'w']]);
    await db.close();
  });

  // audit7 H6-44：含裸 \r 的字段导出必须加引号；导出后再解析不得被拆成两条记录。
  await t('audit7 H6-44 含裸回车的 CSV 字段转义且往返可逆', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'h6-44-'));
    const db = new Database(path.join(dir, 'db.json'), { autoSave: false });
    await db.createTable('v', { a: { type: 'string' } });
    await db.insert('v', [{ a: 'x\ry' }]);
    const p = path.join(dir, 'v.csv');
    db.exportCSV(p, 'v');
    const raw = fs.readFileSync(p, 'utf8');
    assert.ok(raw.includes('"x\ry"'), `含 CR 字段必须加引号，实际 ${JSON.stringify(raw)}`);
    assert.deepStrictEqual(db._parseCSV(raw, ','), [['a'], ['x\ry']]);
    const db2 = new Database(':memory:');
    await db2.createTable('v', { a: { type: 'string' } });
    const r = await importFromCSV(db2, 'v', raw);
    assert.strictEqual(r.inserted, 1);
    assert.deepStrictEqual(await db2.find('v', {}), [{ a: 'x\ry' }]);
    await db.close(); await db2.close();
  });

  // audit7 H6-45：backup/restore 往返必须保留主键、自增、必填、默认值与视图。
  await t('audit7 H6-45 backup/restore 保留表结构约束与视图', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'h6-45-'));
    const db = new Database(path.join(dir, 'db.json'), { autoSave: false });
    await db.createTable('q', {
      id: { type: 'integer', primaryKey: true, autoIncrement: true },
      v: { type: 'string', required: true, default: 'x' },
      n: { type: 'integer', default: 5 },
    });
    await db.insert('q', [{ v: 'alpha' }, { v: 'beta', n: 9 }]);
    await db.query('CREATE VIEW vq AS SELECT v FROM q');
    const bk = path.join(dir, 'backup.json');
    db.backup(bk);
    const db2 = new Database(':memory:');
    db2.restore(bk);
    const sch = await db2.getTableSchema('q');
    assert.strictEqual(sch.id.primaryKey, true);
    assert.strictEqual(sch.id.autoIncrement, true);
    assert.strictEqual(sch.v.required, true);
    assert.strictEqual(sch.v.default, 'x');
    assert.strictEqual(sch.n.default, 5);
    assert.deepStrictEqual(await db2.find('q', {}), [
      { v: 'alpha', n: 5, id: 1 },
      { v: 'beta', n: 9, id: 2 },
    ]);
    assert.deepStrictEqual(db2.getViews(), ['vq']);
    await db.close(); await db2.close();
  });

  // audit7 H6-45 兼容：旧版扁平备份（{ table: rows }，无 schema 信封）仍可还原。
  await t('audit7 H6-45 旧版扁平备份仍可 restore', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'h6-45b-'));
    const p = path.join(dir, 'old.json');
    fs.writeFileSync(p, JSON.stringify({ t: [{ a: 1, b: 'x' }, { a: 2, b: 'y' }] }));
    const db = new Database(':memory:');
    db.restore(p);
    assert.deepStrictEqual(await db.find('t', {}), [{ a: 1, b: 'x' }, { a: 2, b: 'y' }]);
    await db.close();
  });

  // audit7 H6-46：importFromCSV 遇到单行类型非法值应逐行跳过并记 warnings，
  // 其余行继续入库，不得整批抛错回滚（与 Database#importCSV 口径一致）。
  await t('audit7 H6-46 importFromCSV 坏行跳过告警、其余行入库', async () => {
    const db = new Database(':memory:');
    await db.createTable('c', { id: { type: 'integer' }, name: { type: 'string' }, age: { type: 'integer' } });
    const csv = 'id,name,age\n1,Alice,30\n2,Bob,xx\n3,Carol,25\n';
    const r = await importFromCSV(db, 'c', csv);
    assert.strictEqual(r.inserted, 2);
    assert.strictEqual(r.warnings.length, 1);
    assert.strictEqual(r.warnings[0].row, 3);
    assert.ok(/integer/.test(r.warnings[0].message), `告警应说明整数转换失败，实际 ${r.warnings[0].message}`);
    assert.deepStrictEqual(await db.find('c', {}), [
      { id: 1, name: 'Alice', age: 30 },
      { id: 3, name: 'Carol', age: 25 },
    ]);
    await db.close();
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
