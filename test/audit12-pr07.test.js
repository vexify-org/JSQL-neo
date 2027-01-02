/* audit12 PR07 回归测试：E/01 CLI 单文件 JSON 导出保留二级索引与复合唯一组；
   E/02 import 识别 db.backup() 备份信封；E/03 发布包剔除测试文件与演示媒体；
   E/04 exportTableToCSV 分块遍历不全表物化；E/05 软删行往返保留 _deleted 标记不复活。 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const Database = require('../lib/database.js');
const { executeSQL } = require('../lib/sql.js');
const migrate = require('../lib/migrate.js');
const pkg = require('../package.json');

const ROOT = path.join(__dirname, '..');
const BIN = path.join(ROOT, 'bin', 'jsql');
let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`ok - ${name}`); }
  catch (e) { failed++; console.error(`not ok - ${name}\n  ${(e && e.message) || e}`); }
}

const mkdir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'a12-pr07-'));
const rmdir = (d) => { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* 忽略 */ } };
const cliEnv = () => ({ ...process.env, JSQL_NO_STAR_NAG: '1', JSQL_NO_YAGGS: '1' });
function runCli(args) {
  return spawnSync(process.execPath, [BIN, ...args], {
    encoding: 'utf8', cwd: os.tmpdir(), env: cliEnv(), timeout: 6000
  });
}

(async () => {
  // ---------- E/01 [P2]：exportToFile 单文件 JSON 必须随 schema 带出索引/唯一组清单 ----------
  await t('audit12 E/01 exportToFile 往返保留二级索引与复合唯一组，重复复合键被 1062 拒绝', async () => {
    const dir = mkdir();
    try {
      const src = new Database(path.join(dir, 'src.json'), { autoSave: false });
      await executeSQL(src, "CREATE TABLE users (id INTEGER PRIMARY KEY AUTO_INCREMENT, name TEXT, age INTEGER, city TEXT, UNIQUE(name, age))");
      await executeSQL(src, "CREATE INDEX idx_users_city ON users(city)");
      await src.insert('users', { name: '李四', age: 30, city: '广州' });
      await src.insert('users', { name: '王五', age: null, city: null });
      await src.insert('users', { name: '陈七', age: 25, city: '上海' });
      const outFile = path.join(dir, 'users.json');
      await migrate.exportToFile(src, 'users', outFile);
      await src.stop();

      const payload = JSON.parse(fs.readFileSync(outFile, 'utf8'));
      assert.ok('__indexes__' in payload.schema, '导出 schema 应携带 __indexes__ 清单');
      assert.ok('__uniqueGroups__' in payload.schema, '导出 schema 应携带 __uniqueGroups__ 清单');

      const dst = new Database(path.join(dir, 'dst.json'), { autoSave: false });
      const res = await migrate.importFromJSON(dst, fs.readFileSync(outFile, 'utf8'), { overwrite: true });
      assert.strictEqual(res.inserted, 3, '应导入 3 行');
      await dst.stop();

      const reopen = new Database(path.join(dir, 'dst.json'), { autoSave: false });
      const tbl = reopen._tables.users;
      assert.deepStrictEqual(Object.keys(tbl._indexes), ['city'], '重开后二级索引应存在');
      assert.deepStrictEqual(tbl._uniqueIndexes.map(u => u.columns), [['name', 'age']], '重开后复合唯一组应存在');
      await assert.rejects(
        () => reopen.insert('users', { name: '李四', age: 30, city: '重复行' }),
        (e) => e.code === 1062 || e.errno === 1062,
        '重复复合键必须被唯一约束拒绝（1062）'
      );
      assert.strictEqual((await reopen.find('users', {})).length, 3, '拒绝后仍为 3 行');
      await reopen.stop();
    } finally { rmdir(dir); }
  });

  // ---------- E/01：真实 CLI `jsql export` / `jsql import` 子进程链路 ----------
  await t('audit12 E/01 CLI export/import 子进程链路重建索引与复合唯一组', async () => {
    const dir = mkdir();
    try {
      const srcPath = path.join(dir, 'src.json');
      const src = new Database(srcPath, { autoSave: false });
      await executeSQL(src, "CREATE TABLE users (id INTEGER PRIMARY KEY AUTO_INCREMENT, name TEXT, age INTEGER, city TEXT, UNIQUE(name, age))");
      await executeSQL(src, "CREATE INDEX idx_users_city ON users(city)");
      await src.insert('users', { name: '李四', age: 30, city: '广州' });
      await src.insert('users', { name: '陈七', age: 25, city: '上海' });
      src.save();
      await src.close();

      const outFile = path.join(dir, 'users.json');
      const exp = runCli(['export', 'users', outFile, '--db', srcPath]);
      assert.strictEqual(exp.status, 0, `export 失败: ${exp.stderr}`);
      const payload = JSON.parse(fs.readFileSync(outFile, 'utf8'));
      assert.ok('__uniqueGroups__' in payload.schema, 'CLI 导出应带复合唯一组清单');

      const dstPath = path.join(dir, 'dst.json');
      const imp = runCli(['import', outFile, '--db', dstPath, '--overwrite']);
      assert.strictEqual(imp.status, 0, `import 失败: ${imp.stderr}`);

      const dst = new Database(dstPath, { autoSave: false });
      const tbl = dst._tables.users;
      assert.deepStrictEqual(Object.keys(tbl._indexes), ['city'], 'CLI 导入后二级索引应存在');
      assert.deepStrictEqual(tbl._uniqueIndexes.map(u => u.columns), [['name', 'age']], 'CLI 导入后复合唯一组应存在');
      await assert.rejects(
        () => dst.insert('users', { name: '李四', age: 30, city: '重复行' }),
        (e) => e.code === 1062 || e.errno === 1062,
        'CLI 导入后重复复合键必须被拒绝'
      );
      await dst.close();
    } finally { rmdir(dir); }
  });

  // ---------- E/02 [P3]：importFromJSON 识别 db.backup() 备份信封 ----------
  await t('audit12 E/02 importFromJSON 解包 __jsql_backup__ 信封导入表与行', async () => {
    const dir = mkdir();
    try {
      const src = new Database(path.join(dir, 'src.json'), { autoSave: false });
      await executeSQL(src, "CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT)");
      await src.insert('t', { id: 1, name: '备份行 中文' });
      const backupFile = path.join(dir, 'backup.json');
      src.backup(backupFile);
      await src.stop();

      const dst = new Database(path.join(dir, 'dst.json'), { autoSave: false });
      const res = await migrate.importFromJSON(dst, fs.readFileSync(backupFile, 'utf8'), { overwrite: true });
      assert.deepStrictEqual(res.created, ['t'], '信封内表应被创建');
      assert.strictEqual(res.inserted, 1, '应导入 1 行');
      assert.deepStrictEqual(res.errors, [], '不应有导入错误');
      assert.deepStrictEqual(await dst.find('t', {}), [{ id: 1, name: '备份行 中文' }]);
      await dst.stop();
    } finally { rmdir(dir); }
  });

  // ---------- E/02：CLI `jsql import` 识别备份信封，0 表 0 行静默结束不再发生 ----------
  await t('audit12 E/02 CLI import 备份信封成功导入（非 0 表 0 行）', async () => {
    const dir = mkdir();
    try {
      const src = new Database(path.join(dir, 'src.json'), { autoSave: false });
      await executeSQL(src, "CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT)");
      await src.insert('t', { id: 7, name: 'cli 信封行' });
      const backupFile = path.join(dir, 'backup.json');
      src.backup(backupFile);
      await src.stop();

      const dstPath = path.join(dir, 'dst.json');
      const imp = runCli(['import', backupFile, '--db', dstPath, '--overwrite']);
      assert.strictEqual(imp.status, 0, `import 失败: ${imp.stderr}`);
      const dst = new Database(dstPath, { autoSave: false });
      assert.deepStrictEqual(dst.getTables(), ['t'], 'CLI 导入后应有表 t');
      assert.deepStrictEqual(await dst.find('t', {}), [{ id: 7, name: 'cli 信封行' }]);
      await dst.close();
    } finally { rmdir(dir); }
  });

  // ---------- E/03 [P3]：发布包 files 白名单剔除测试与演示大媒体，保留运行时目录 ----------
  await t('audit12 E/03 package.json files 不含 test/，排除 demo 媒体，保留运行时清单', () => {
    const files = pkg.files || [];
    assert.ok(!files.includes('test/'), 'files 清单不应再携带 test/ 目录');
    for (const demo of ['!doc/demo.mp4', '!doc/demo.gif', '!doc/demo.cast']) {
      assert.ok(files.includes(demo), `files 清单应排除 ${demo}`);
    }
    assert.ok(!files.some(f => /^doc\/demo\./.test(f)), '不应正向打包 doc/demo.* 媒体');
    // audit23 S14-06：native/ 源码树中并不存在（由 postinstall 安装后填充），不应列为打包白名单
    for (const runtime of ['index.js', 'index.d.ts', 'lib/', 'bin/', 'src/', 'wasm/']) {
      assert.ok(files.includes(runtime), `运行时必需项 ${runtime} 应保留在 files 清单`);
    }
    assert.ok(!files.includes('native/'), 'files 不应再列不存在的 native/ 目录');
  });

  // ---------- E/04 [P3]：exportTableToCSV 分块遍历，表头与行内容保真 ----------
  await t('audit12 E/04 exportTableToCSV 表头/行数/中文内容保真，可被 importFromCSV 读回', async () => {
    const db = new Database(':memory:');
    await db.createTable('big', { id: { type: 'integer', primaryKey: true }, label: { type: 'string' } });
    const rows = [];
    for (let i = 1; i <= 2000; i++) rows.push({ id: i, label: '标签-' + i + ' 中文' });
    await db.insert('big', rows);
    const csv = await migrate.exportTableToCSV(db, 'big');
    const lines = csv.trim().split('\n');
    assert.strictEqual(lines[0], 'id,label', 'CSV 表头应为列名顺序');
    assert.strictEqual(lines.length, 2001, 'CSV 应含表头 + 2000 行');
    assert.ok(lines[1].includes('标签-1 中文'), '首行中文内容应保真');

    const dst = new Database(':memory:');
    await dst.createTable('big', { id: { type: 'integer', primaryKey: true }, label: { type: 'string' } });
    const back = await migrate.importFromCSV(dst, 'big', csv, { overwrite: true });
    assert.strictEqual(back.inserted, 2000, 'CSV 往返行数应一致');
    await db.stop(); await dst.stop();
  });

  // ---------- E/05 [P3]：软删行经 JSON 往返保留 _deleted/_deletedAt，不复活为可见活动行 ----------
  await t('audit12 E/05 软删除行往返保留标记，find 不可见、存储层仍在', async () => {
    const src = new Database(':memory:');
    await src.createTable('notes', {
      id: { type: 'integer', primaryKey: true },
      body: { type: 'string' },
      _softDelete: true
    });
    await src.insert('notes', { id: 1, body: '保留行' });
    await src.insert('notes', { id: 2, body: '待软删行' });
    src._tables.notes.removeSoft({ id: 2 });

    const dump = await migrate.exportAllToJSON(src, null, { includeSoftDeleted: true });
    const dst = new Database(':memory:');
    const res = await migrate.importFromJSON(dst, dump, { overwrite: true });
    assert.strictEqual(res.inserted, 2, '应导入 2 行（含软删行）');
    assert.deepStrictEqual(await dst.find('notes', {}), [{ id: 1, body: '保留行' }], '软删行不应在可见视图复活');
    const stored = dst._tables.notes._rows.map(r => ({ id: r.id, body: r.body, _deleted: r._deleted, _deletedAt: r._deletedAt }));
    assert.deepStrictEqual(stored[0], { id: 1, body: '保留行', _deleted: undefined, _deletedAt: undefined });
    assert.strictEqual(stored[1]._deleted, true, '存储层应保留 _deleted 标记');
    assert.ok(stored[1]._deletedAt, '存储层应保留 _deletedAt 时间戳');
    await src.stop(); await dst.stop();
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error('FATAL', e); process.exit(1); });
