/* audit16 PR05 回归测试：CLI / TUI / migrate 侧 5 条 P3 缺陷
   J-01 `jsql bench --rows 0` 文本不再输出 NaN/s，JSON insertPerSec 与文本同口径（0）；
   J-02 TUI `\tables` 不泄漏内部迁移记账表 `__meta__`（复用 getTables() 过滤口径）；
   J-03 TUI 纯元命令批处理成功退出 0，只有 SQL 解析/执行失败才非 0；
   J-09 migrate CSV 表头大小写变体按大小写不敏感映射到 schema 列，不再丢列；
   J-11 `addMigration` 注册重复 version 直接抛错，版本号唯一约束生效。
   走公共 API 与 CLI 子进程，不依赖外部驱动。 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const Database = require('../lib/database.js');
const migrate = require('../lib/migrate.js');

const ROOT = path.join(__dirname, '..');
const BIN = path.join(ROOT, 'bin', 'jsql');
const env = Object.assign({}, process.env, { JSQL_NO_STAR_NAG: '1', JSQL_OFFLINE: '1', JSQL_NO_YAGGS: '1' });

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`ok - ${name}`); }
  catch (e) { failed++; console.error(`not ok - ${name}\n  ${(e && e.message) || e}`); }
}

const rmdir = (d) => { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* 忽略 */ } };
const cliSync = (args, opts = {}) => spawnSync(process.execPath, [BIN, ...args], {
  encoding: 'utf8', env, input: opts.input, timeout: 30000,
});

(async () => {
  // ---------- J-01 [P3]：空库基准速率不再 NaN/s，文本与 JSON 同口径 ----------
  await t('audit16 J-01 bench --rows 0 文本输出 0/s 而非 NaN/s', async () => {
    const r = cliSync(['bench', '--rows', '0', '--iterations', '1']);
    assert.strictEqual(r.status, 0, '空库基准应退出 0: ' + r.stdout + r.stderr);
    assert.ok(/0\/s/.test(r.stdout), '速率应为 0/s: ' + r.stdout);
    assert.ok(!/NaN/.test(r.stdout), '不应出现 NaN: ' + r.stdout);
  });

  await t('audit16 J-01 bench --rows 0 --json insertPerSec 为 0（不再退化为 null）', async () => {
    const r = cliSync(['bench', '--rows', '0', '--iterations', '1', '--json']);
    assert.strictEqual(r.status, 0, '空库基准 JSON 应退出 0: ' + r.stdout + r.stderr);
    const out = JSON.parse(r.stdout.trim());
    assert.strictEqual(out.ok, true);
    assert.strictEqual(out.rows, 0);
    assert.strictEqual(out.insertPerSec, 0, 'insertPerSec 应为数值 0，实际: ' + r.stdout);
  });

  // ---------- J-02 [P3]：TUI \tables 不泄漏 __meta__ ----------
  const metaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'a16-pr05-j02-'));
  try {
    const seed = new Database(path.join(metaDir, 'app'), { autoSave: true });
    await seed.query('CREATE TABLE t(id INT PRIMARY KEY, name TEXT)', { safety: false });
    await seed.insert('t', [{ id: 1, name: 'x' }]);
    await seed.close();

    await t('audit16 J-02 TUI \\tables 清单不含内部记账表 __meta__', async () => {
      const r = cliSync(['tui', '--data-dir', metaDir, '--db', 'app'], { input: '\\tables\n' });
      assert.strictEqual(r.status, 0, '\\tables 成功应退出 0: ' + r.stdout + r.stderr);
      assert.ok(/\bt\b/.test(r.stdout), '用户表 t 应在清单中: ' + r.stdout);
      assert.ok(!/__meta__/.test(r.stdout), '__meta__ 不应泄漏到 TUI 表清单: ' + r.stdout);
    });
  } finally {
    rmdir(metaDir);
  }

  // ---------- J-03 [P3]：纯元命令批处理成功退出 0 ----------
  const exitDir = fs.mkdtempSync(path.join(os.tmpdir(), 'a16-pr05-j03-'));
  try {
    const seed = new Database(path.join(exitDir, 'app'), { autoSave: true });
    await seed.query('CREATE TABLE t(id INT PRIMARY KEY, name TEXT)', { safety: false });
    await seed.close();

    await t('audit16 J-03 TUI 纯 \\db 元命令批处理退出 0（不再误报 no SQL statements）', async () => {
      const r = cliSync(['tui', '--data-dir', exitDir, '--db', 'app'], { input: '\\db\n' });
      assert.strictEqual(r.status, 0, '纯元命令成功应退出 0: ' + r.stdout + r.stderr);
      assert.ok(/current database: app/.test(r.stdout), '应回显当前库: ' + r.stdout);
      assert.ok(!/no SQL statements/.test(r.stdout + r.stderr), '不应打印无语句告警: ' + r.stderr);
    });

    await t('audit16 J-03 契约回归：合法 SQL 退出 0，非法 SQL 仍非 0', async () => {
      const ok = cliSync(['tui', '--data-dir', exitDir, '--db', 'app'], { input: 'SELECT 1 AS n;\n' });
      assert.strictEqual(ok.status, 0, '合法 SQL 应退出 0: ' + ok.stdout + ok.stderr);
      const bad = cliSync(['tui', '--data-dir', exitDir, '--db', 'app'], { input: 'SELEC 1;\n' });
      assert.notStrictEqual(bad.status, 0, '非法 SQL 仍应非 0: ' + bad.status);
    });
  } finally {
    rmdir(exitDir);
  }

  // ---------- J-09 [P3]：CSV 表头大小写不敏感映射 ----------
  await t('audit16 J-09 CSV 小写表头映射到大写 schema 列，列值不丢失', async () => {
    const db = new Database(':memory:');
    try {
      await db.query('CREATE TABLE c(ID INT PRIMARY KEY, NAME TEXT)', { safety: false });
      const res = await migrate.importFromCSV(db, 'c', 'id,name\n1,foo\n');
      assert.strictEqual(res.inserted, 1);
      assert.ok(!(res.warnings || []).some((w) => w.kind === 'unknownColumn'),
        '大小写匹配的列不应记 unknownColumn: ' + JSON.stringify(res.warnings));
      const rows = await db.find('c', {});
      assert.deepStrictEqual(rows, [{ ID: 1, NAME: 'foo' }], 'NAME 列值必须落库: ' + JSON.stringify(rows));
    } finally {
      db.stop();
    }
  });

  await t('audit16 J-09 契约回归：schema 外的幽灵列仍被丢弃并告警', async () => {
    const db = new Database(':memory:');
    try {
      await db.createTable('d', { id: { type: 'integer' }, name: { type: 'string' } });
      const res = await migrate.importFromCSV(db, 'd', 'id,name,ghost\n1,alice,xyz\n');
      assert.ok(res.warnings && res.warnings.some((w) => w.kind === 'unknownColumn' && w.column === 'ghost'),
        '幽灵列 ghost 应记 unknownColumn: ' + JSON.stringify(res.warnings));
      const rows = await db.find('d', {});
      assert.deepStrictEqual(Object.keys(rows[0]).sort(), ['id', 'name']);
    } finally {
      db.stop();
    }
  });

  // ---------- J-11 [P3]：addMigration 拒绝重复 version ----------
  await t('audit16 J-11 addMigration 重复 version 抛错并带已注册名称上下文', async () => {
    const db = new Database(':memory:');
    try {
      db.addMigration({ version: 1, name: 'm1',
        up: async (d) => { await d.createTable('x', { id: { type: 'integer', primaryKey: true } }); },
        down: async (d) => { await d.dropTable('x'); } });
      assert.throws(
        () => db.addMigration({ version: 1, name: 'm1b', up: async () => {} }),
        /duplicate migration version 1.*m1/,
        '重复 version 应抛错并指明先注册的迁移'
      );
    } finally {
      db.stop();
    }
  });

  await t('audit16 J-11 契约回归：不同 version 注册后按版本迁移成功', async () => {
    const db = new Database(':memory:');
    try {
      db.addMigration({ version: 1, name: 'init',
        up: async (d) => { await d.createTable('a', { x: { type: 'integer' } }); },
        down: async (d) => { await d.dropTable('a'); } });
      db.addMigration({ version: 2, name: 'seed',
        up: async (d) => { await d.insert('a', [{ x: 1 }]); },
        down: async () => {} });
      await db.migrate();
      assert.strictEqual(db._getCurrentVersion(), 2);
      assert.deepStrictEqual(await db.find('a', {}), [{ x: 1 }]);
    } finally {
      db.stop();
    }
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error('FATAL', e); process.exit(1); });
