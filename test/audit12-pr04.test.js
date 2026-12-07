/* audit12 PR04 回归测试：A/03 锁文件幻影库；B/02 迁移失败残留阻塞重试；
   B/03 disk 重启迁移版本未懒加载；B/08 __meta__ 泄漏表内省；E/06 CLI 目录模式库 EISDIR */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const Database = require('../lib/database.js');
const { executeSQL } = require('../lib/sql.js');
const { createMultiServer } = require('../lib/multiserver.js');

const ROOT = path.join(__dirname, '..');
const BIN = path.join(ROOT, 'bin', 'jsql');
const env = Object.assign({}, process.env, { JSQL_NO_STAR_NAG: '1' });

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`ok - ${name}`); }
  catch (e) { failed++; console.error(`not ok - ${name}\n  ${(e && e.message) || e}`); }
}

const rmdir = (d) => { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* 忽略 */ } };
const cliSync = (args) => spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', env, timeout: 30000 });

(async () => {
  // ---------- A/03 [P3]：.lock 内部锁文件不得进入 SHOW DATABASES / listDatabases ----------
  await t('audit12 A/03 listDatabases 排除 <db>.lock 锁文件幻影库', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'a12-p04-a03-'));
    fs.mkdirSync(path.join(dir, 'shop'));
    fs.writeFileSync(path.join(dir, 'shop.lock'), ''); // 引擎并发控制产物
    const srv = createMultiServer({ port: 0, host: '127.0.0.1', dataDir: dir });
    const names = await srv.mysql.listDatabases();
    assert.deepStrictEqual(names, ['shop'], '锁文件不应被枚举成数据库: ' + JSON.stringify(names));
    srv.close();
    rmdir(dir);
  });

  // ---------- B/02 [P2]：up() 抛错后补偿清理新建表，重跑不撞 already exists ----------
  await t('audit12 B/02 迁移失败残留表被回滚清理，重跑抛原始错误而非 ER_TABLE_EXISTS_ERROR', async () => {
    const db = new Database(':memory:');
    db.addMigration({
      version: 1, name: 'ok',
      up: async (d) => { await d.createTable('t1', { id: { type: 'integer', primaryKey: true } }); },
      down: async (d) => { await d.dropTable('t1'); }
    });
    db.addMigration({
      version: 2, name: 'boom',
      up: async (d) => { await d.createTable('t2', { id: { type: 'integer' } }); throw new Error('migration boom'); },
      down: async () => {}
    });
    await assert.rejects(() => db.migrate(), /migration boom/);
    assert.deepStrictEqual(await db.getTables(), ['t1'], '失败迁移新建的 t2 应被补偿清理');
    assert.strictEqual(db._getCurrentVersion(), 1, '失败后版本号不应推进');
    await assert.rejects(() => db.migrate(), (e) => {
      assert.strictEqual(e.message, 'migration boom');
      assert.notStrictEqual(e.code, 'ER_TABLE_EXISTS_ERROR', '重跑不得撞 already exists');
      return true;
    });
    assert.deepStrictEqual(await db.getTables(), ['t1'], '二次失败后现场仍可重试');
    await db.close();
  });

  // ---------- B/03 [P2]：disk 重启后 __meta__ 懒加载读回版本，重跑 migrate 不撞 1050 ----------
  await t('audit12 B/03 disk 重启后迁移版本读回 2，重跑 migrate 不抛 1050', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'a12-p04-b03-'));
    let db = new Database(dir, { mode: 'disk', fileLock: false });
    db.addMigration({
      version: 1, name: 'init',
      up: async (d) => { await d.createTable('users', { id: { type: 'integer', primaryKey: true }, name: { type: 'string' } }); },
      down: async (d) => { await d.dropTable('users'); }
    });
    db.addMigration({
      version: 2, name: 'add_email',
      up: async (d) => { await d.query('ALTER TABLE users ADD COLUMN email TEXT', { allowWrites: true }); },
      down: async () => {}
    });
    await db.migrate();
    assert.strictEqual(db._getCurrentVersion(), 2);
    await db.close();

    db = new Database(dir, { mode: 'disk', fileLock: false });
    assert.strictEqual(db._getCurrentVersion(), 2, '重启后持久化版本号应懒加载读回 2');
    db.addMigration({ version: 1, name: 'init', up: async () => {}, down: async () => {} });
    db.addMigration({ version: 2, name: 'add_email', up: async () => {}, down: async () => {} });
    await db.migrate(); // 不得抛 ER_TABLE_EXISTS_ERROR(1050)
    assert.deepStrictEqual(await db.getTables(), ['users']);
    await db.close();
    rmdir(dir);
  });

  // ---------- B/08 [P3]：__meta__ 不泄漏进用户侧表内省三条路径 ----------
  await t('audit12 B/08 __meta__ 不进入 getTables/SHOW TABLES/information_schema.tables', async () => {
    const db = new Database(':memory:');
    await db.createTable('users', { id: { type: 'integer', primaryKey: true }, name: { type: 'string' } });
    db.addMigration({ version: 1, name: 'init', up: async (d) => { await d.insert('users', { id: 1, name: 'x' }); }, down: async () => {} });
    await db.migrate();

    assert.deepStrictEqual(await db.getTables(), ['users']);
    const show = await db.query('SHOW TABLES');
    assert.deepStrictEqual(show.rows, [['users']]);
    const info = await db.query('SELECT table_name FROM information_schema.tables');
    assert.deepStrictEqual(info.rows.map(r => r[0]), ['users']);
    assert.deepStrictEqual(Object.keys(db.export()), ['users']);
    await db.close();
  });

  // ---------- E/06 [P3]：CLI export/import --db 识别目录模式库，不再裸抛 EISDIR ----------
  await t('audit12 E/06 CLI export/import 指向目录模式库成功，不报 EISDIR', async () => {
    const base = path.join(ROOT, 'data', 'e06');
    rmdir(base);
    fs.mkdirSync(path.join(base, 'src'), { recursive: true });

    const buildCode = `
      const path = require('path');
      const { Database, executeSQL } = require(${JSON.stringify(path.join(ROOT, 'index.js'))});
      (async () => {
        const db = new Database(${JSON.stringify(path.join(base, 'src'))}, { mode: 'disk', autoSave: false, fileLock: false });
        await executeSQL(db, 'CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT)');
        await db.insert('t', { id: 1, name: '目录模式行' });
        await db.stop();
      })();`;
    const build = spawnSync(process.execPath, ['-e', buildCode], { encoding: 'utf8', env, timeout: 30000 });
    assert.strictEqual(build.status, 0, '目录库构造失败: ' + build.stderr);

    const outFile = path.join(base, 'out.json');
    const exp = cliSync(['export', 't', outFile, '--db', path.join(base, 'src')]);
    assert.strictEqual(exp.status, 0, 'export 目录库应成功: ' + exp.stderr + exp.stdout);
    assert.ok(!/EISDIR/.test(exp.stderr + exp.stdout), '不得裸抛 EISDIR');

    const dst = path.join(base, 'dst');
    fs.mkdirSync(dst, { recursive: true }); // 已存在目录 → 按目录模式打开
    const imp = cliSync(['import', outFile, '--db', dst]);
    assert.strictEqual(imp.status, 0, 'import 目录库应成功: ' + imp.stderr + imp.stdout);
    assert.ok(/1 row/.test(imp.stdout), '导入应落 1 行: ' + imp.stdout);
    rmdir(base);
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error('FATAL', e); process.exit(1); });
