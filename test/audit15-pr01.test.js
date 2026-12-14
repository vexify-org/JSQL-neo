/*
 * audit15 pr01 回归测试：F-01 / F-02 / F-03 / F-04 / F-05。
 *   node test/audit15-pr01.test.js
 *
 * 覆盖：
 *   F-01 [P3] CSV schema 文件名：文档口径 <file>.csv.schema.json 优先，
 *              历史口径 <file>.schema.json 兜底；两者都能自动建表。
 *   F-02 [P2] db.restore() / db.import() 整表替换前先清空再校验，
 *              不再拿备份行跟旧行撞 1062；非法行仍拒绝且旧行不被污染。
 *   F-03 [P2] CSV 往返 DECIMAL/NUMERIC 保留十进制字符串，不经过 Number()；
 *              FLOAT/DOUBLE 仍归一成 JS number。
 *   F-04 [P2] 版本号不连续时回退版本取「前一条已注册迁移」，不再记 m.version-1，
 *              中间补丁迁移不会被静默跳过。
 *   F-05 [P3] mysqldump --databases 头部 CREATE DATABASE / USE 按兼容噪声跳过，
 *              数据已导入时 --json ok:true、退出码 0；真正的坏语句仍计入 errors。
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const Database = require(path.join(ROOT, 'lib', 'database'));
const { executeSQL } = require(path.join(ROOT, 'lib', 'sql.js'));
const migrate = require(path.join(ROOT, 'lib', 'migrate.js'));

let passed = 0;
let failed = 0;

async function t(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`ok - ${name}`);
  } catch (e) {
    failed++;
    console.error(`not ok - ${name}\n  ${(e && e.message) || e}`);
  }
}

const env = { ...process.env, JSQL_NO_STAR_NAG: '1' };
const mkdir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'a15-pr01-'));
const rmdir = (d) => { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* 忽略 */ } };

function runCli(args, cwd) {
  return spawnSync(process.execPath, [path.join(ROOT, 'bin', 'jsql'), ...args], {
    cwd, env, encoding: 'utf8'
  });
}

async function stopDb(db) {
  if (!db) return;
  try { await (typeof db.stop === 'function' ? db.stop() : db.close()); } catch { /* 已关闭 */ }
}

(async () => {
  // ------------------------------------------------------------
  // F-01：CSV schema 文件名口径（CLI 子进程，真实落盘）
  // ------------------------------------------------------------
  await t('F-01 文档口径 people.csv.schema.json 可自动建表并导入行', async () => {
    const dir = mkdir();
    try {
      fs.writeFileSync(path.join(dir, 'people.csv'), 'id,name\n1,Alice\n');
      fs.writeFileSync(path.join(dir, 'people.csv.schema.json'),
        '{"id":"integer primary key","name":"string"}');
      const dbPath = path.join(dir, 'app.json');
      const r = runCli(['import', 'people.csv', '--table', 'people', '--db', dbPath], dir);
      assert.strictEqual(r.status, 0, `应退出 0，stderr=${r.stderr}`);
      const db = new Database(dbPath);
      const rows = await db.find('people', {});
      assert.strictEqual(rows.length, 1);
      assert.strictEqual(rows[0].name, 'Alice');
      await stopDb(db);
    } finally { rmdir(dir); }
  });

  await t('F-01 历史口径 people.schema.json 兜底仍可自动建表', async () => {
    const dir = mkdir();
    try {
      fs.writeFileSync(path.join(dir, 'people.csv'), 'id,name\n2,Bob\n');
      fs.writeFileSync(path.join(dir, 'people.schema.json'),
        '{"id":"integer primary key","name":"string"}');
      const dbPath = path.join(dir, 'app.json');
      const r = runCli(['import', 'people.csv', '--table', 'people', '--db', dbPath], dir);
      assert.strictEqual(r.status, 0, `应退出 0，stderr=${r.stderr}`);
      const db = new Database(dbPath);
      const rows = await db.find('people', {});
      assert.strictEqual(rows.length, 1);
      assert.strictEqual(rows[0].name, 'Bob');
      await stopDb(db);
    } finally { rmdir(dir); }
  });

  await t('F-01 无 schema 文件且表不存在时仍拒绝（不报成功）', async () => {
    const dir = mkdir();
    try {
      fs.writeFileSync(path.join(dir, 'people.csv'), 'id,name\n3,Carol\n');
      const dbPath = path.join(dir, 'app.json');
      const r = runCli(['import', 'people.csv', '--table', 'people', '--db', dbPath], dir);
      assert.notStrictEqual(r.status, 0, '缺 schema 且表不存在应非零退出');
      assert.match(r.stderr, /schema|auto-create/i);
    } finally { rmdir(dir); }
  });

  // ------------------------------------------------------------
  // F-02：restore / import 整表替换，不与旧行撞 1062
  // ------------------------------------------------------------
  await t('F-02 restore 到非空同名表：整表替换为备份内容，不抛 1062', async () => {
    const dir = mkdir();
    try {
      const src = new Database(path.join(dir, 'a.json'));
      await executeSQL(src, 'CREATE TABLE t (id INT PRIMARY KEY, name TEXT)');
      await executeSQL(src, "INSERT INTO t VALUES (1,'a'),(2,'b')");
      const backupPath = path.join(dir, 'bk.json');
      src.backup(backupPath);
      await stopDb(src);

      const dst = new Database(path.join(dir, 'b.json'));
      await executeSQL(dst, 'CREATE TABLE t (id INT PRIMARY KEY, name TEXT)');
      await executeSQL(dst, "INSERT INTO t VALUES (1,'old'),(2,'old2'),(3,'old3')");
      const summary = dst.restore(backupPath);
      assert.strictEqual(summary.inserted, 2);
      const rows = await dst.find('t', {});
      assert.deepStrictEqual(rows.map(r => [r.id, r.name]).sort(), [[1, 'a'], [2, 'b']]);
      await stopDb(dst);
    } finally { rmdir(dir); }
  });

  await t('F-02 db.import 到非空同名表：整表替换，不抛 1062', async () => {
    const src = new Database(':memory:');
    await executeSQL(src, 'CREATE TABLE t (id INT PRIMARY KEY, v TEXT)');
    await executeSQL(src, "INSERT INTO t VALUES (1,'a'),(2,'b')");
    const snap = src.export();
    await stopDb(src);

    const dst = new Database(':memory:');
    await executeSQL(dst, 'CREATE TABLE t (id INT PRIMARY KEY, v TEXT)');
    await executeSQL(dst, "INSERT INTO t VALUES (1,'old'),(2,'old')");
    dst.import(snap);
    const rows = await dst.find('t', {});
    assert.deepStrictEqual(rows.map(r => [r.id, r.v]).sort(), [[1, 'a'], [2, 'b']]);
    await stopDb(dst);
  });

  await t('F-02 非法行仍被拒绝且旧行保持原样（校验错误不被吞掉）', async () => {
    const db = new Database(':memory:');
    await executeSQL(db, 'CREATE TABLE t (id INT PRIMARY KEY, name TEXT NOT NULL)');
    await executeSQL(db, "INSERT INTO t VALUES (1,'old'),(2,'old2')");
    await assert.throws(
      () => db.import({ t: [{ id: 1, name: null }] }),
      (e) => e.code === 1048 || /cannot be null/i.test(e.message)
    );
    const rows = await db.find('t', {});
    assert.strictEqual(rows.length, 2, '校验失败后旧行不应被清空');
    assert.deepStrictEqual(rows.map(r => r.name), ['old', 'old2']);
    await stopDb(db);
  });

  // ------------------------------------------------------------
  // F-03：DECIMAL 精确往返；浮点列仍转 Number
  // ------------------------------------------------------------
  await t('F-03 DECIMAL(22,2) CSV 往返保留精确十进制字符串', async () => {
    const ddl = 'CREATE TABLE money (id INT PRIMARY KEY, amount DECIMAL(22,2))';
    const a = new Database(':memory:');
    await executeSQL(a, ddl);
    await executeSQL(a, 'INSERT INTO money VALUES (1, 123456789012345678.12)');
    const csv = await migrate.exportTableToCSV(a, 'money');
    assert.match(csv, /123456789012345678\.12/);

    const b = new Database(':memory:');
    await executeSQL(b, ddl);
    await migrate.importFromCSV(b, 'money', csv);
    const rows = await b.find('money', {});
    assert.strictEqual(rows[0].amount, '123456789012345678.12');
    await stopDb(a);
    await stopDb(b);
  });

  await t('F-03 FLOAT/DOUBLE 列 CSV 导入仍归一为 JS number', async () => {
    const db = new Database(':memory:');
    await executeSQL(db, 'CREATE TABLE f (id INT PRIMARY KEY, rate FLOAT, ratio DOUBLE)');
    await migrate.importFromCSV(db, 'f', 'id,rate,ratio\n1,1.5,2.25\n');
    const rows = await db.find('f', {});
    assert.strictEqual(typeof rows[0].rate, 'number');
    assert.strictEqual(typeof rows[0].ratio, 'number');
    assert.strictEqual(rows[0].rate, 1.5);
    assert.strictEqual(rows[0].ratio, 2.25);
    await stopDb(db);
  });

  // ------------------------------------------------------------
  // F-04：版本号不连续时回退记录前一条迁移版本
  // ------------------------------------------------------------
  await t('F-04 不连续版本回退到 3 记版本 3；补发的 v4 迁移随后被执行', async () => {
    const db = new Database(':memory:');
    const log = [];
    db.addMigration({ version: 1, up: async d => { log.push('up1'); await d.createTable('a', { x: { type: 'integer' } }); }, down: async d => { log.push('down1'); await d.dropTable('a'); } });
    db.addMigration({ version: 3, up: async d => { log.push('up3'); await d.createTable('b', { x: { type: 'integer' } }); }, down: async d => { log.push('down3'); await d.dropTable('b'); } });
    db.addMigration({ version: 5, up: async d => { log.push('up5'); await d.createTable('c', { x: { type: 'integer' } }); }, down: async d => { log.push('down5'); await d.dropTable('c'); } });

    await db.migrate(5);
    log.length = 0;
    await db.migrate(3);
    assert.strictEqual(db._getCurrentVersion(), 3, '回退到 3 后当前版本应记 3');

    db.addMigration({ version: 4, up: async d => { log.push('up4'); await d.createTable('d', { x: { type: 'integer' } }); }, down: async () => {} });
    log.length = 0;
    await db.migrate();
    assert.ok(log.includes('up4'), '夹在 3 和 5 之间的 v4 迁移必须被执行');
    assert.strictEqual(db._getCurrentVersion(), 5);
    assert.ok((await db.getTables()).includes('d'), 'v4 建的表 d 应存在');
    await stopDb(db);
  });

  await t('F-04 连续版本回退仍记录正确的前一条版本（回归）', async () => {
    const db = new Database(':memory:');
    db.addMigration({ version: 1, up: async d => { await d.createTable('a', { x: { type: 'integer' } }); }, down: async d => { await d.dropTable('a'); } });
    db.addMigration({ version: 2, up: async d => { await d.createTable('b', { x: { type: 'integer' } }); }, down: async d => { await d.dropTable('b'); } });
    db.addMigration({ version: 3, up: async d => { await d.createTable('c', { x: { type: 'integer' } }); }, down: async d => { await d.dropTable('c'); } });
    await db.migrate(3);
    await db.migrate(1);
    assert.strictEqual(db._getCurrentVersion(), 1);
    await stopDb(db);
  });

  // ------------------------------------------------------------
  // F-05：mysqldump --databases 头部库级语句按噪声跳过
  // ------------------------------------------------------------
  const DUMP = [
    'CREATE DATABASE IF NOT EXISTS `shop` /*!40100 DEFAULT CHARACTER SET utf8mb4 */;',
    'USE `shop`;',
    'DROP TABLE IF EXISTS `orders`;',
    'CREATE TABLE `orders` (`id` int NOT NULL, `total` decimal(10,2) DEFAULT NULL, PRIMARY KEY (`id`)) ENGINE=InnoDB;',
    'INSERT INTO `orders` VALUES (1,9.90);'
  ].join('\n');

  await t('F-05 importDump 跳过 CREATE DATABASE / USE，errors 为空且数据落库', async () => {
    const db = new Database(':memory:');
    const result = await migrate.importDump(db, DUMP);
    assert.deepStrictEqual(result.errors, []);
    assert.strictEqual(result.inserted, 1);
    assert.ok(result.created.includes('orders'));
    const rows = await db.find('orders', {});
    assert.strictEqual(rows.length, 1);
    await stopDb(db);
  });

  await t('F-05 CLI --json 输出 ok:true、退出码 0', async () => {
    const dir = mkdir();
    try {
      fs.writeFileSync(path.join(dir, 'dump.sql'), DUMP);
      const dbPath = path.join(dir, 'app.json');
      const r = runCli(['import', 'dump.sql', '--db', dbPath, '--json'], dir);
      assert.strictEqual(r.status, 0, `应退出 0，stderr=${r.stderr}`);
      const out = JSON.parse(r.stdout.trim());
      assert.strictEqual(out.ok, true);
      assert.deepStrictEqual(out.errors, []);
      assert.strictEqual(out.inserted, 1);
    } finally { rmdir(dir); }
  });

  await t('F-05 真正非法的语句仍计入 errors（噪声跳过不吞掉真实错误）', async () => {
    const db = new Database(':memory:');
    const broken = DUMP + '\nINSERT INTO `no_such_table` VALUES (1);';
    const result = await migrate.importDump(db, broken);
    assert.ok(result.errors.length >= 1, '坏语句必须进入 errors 通道');
    await stopDb(db);
  });

  console.log(`${passed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
})().catch((e) => { console.error('FATAL', e); process.exit(1); });
