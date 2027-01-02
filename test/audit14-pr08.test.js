// audit14 pr08 回归测试：F04 语法错误归 1064 带位置 / F07 WebUI 目录库枚举与打开 /
// A5 测试链去重 / C-03 README Disk 示例补 mode: 'disk' / C-06 restore 文档与实现一致。
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const ROOT = path.join(__dirname, '..');
const { Database, WebUI } = require(path.join(ROOT, 'index.js'));
const { executeSQL } = require(path.join(ROOT, 'lib', 'sql.js'));

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`ok - ${name}`); }
  catch (e) { failed++; console.error(`not ok - ${name}\n  ${e && e.message}`); }
}

function request(port, method, p, body) {
  return new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: p,
      headers: body === undefined ? {} : { 'Content-Type': 'application/json' } }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: data }));
    });
    if (body !== undefined) req.write(body);
    req.end();
  });
}

(async () => {
  // ---------- F04：FROM 子句 / 尾部残留 token 语法错误归 1064 并带位置 ----------
  await t('audit14 F04 SELECT * FROM WHERE 抛 1064 且带出错位置', async () => {
    const db = new Database(':memory:');
    await executeSQL(db, 'CREATE TABLE t(k TEXT)');
    let e = null;
    try { await executeSQL(db, 'SELECT * FROM WHERE'); } catch (err) { e = err; }
    assert(e, '应抛解析错误');
    assert.strictEqual(e.code, 1064, '应归 ER_PARSE_ERROR 1064, 实际 ' + e.code);
    assert(typeof e.position === 'number' && e.position > 0, '应带非零出错位置, 实际 ' + e.position);
    assert(/WHERE/.test(e.message), '消息应指向出错 token: ' + e.message);
    db.stop();
  });

  await t('audit14 F04 语句尾部残留 GARBAGE 抛 1064 且带位置', async () => {
    const db = new Database(':memory:');
    await executeSQL(db, 'CREATE TABLE t(k TEXT)');
    let e = null;
    try { await executeSQL(db, 'SELECT * FROM t WHERE id=1 GARBAGE'); } catch (err) { e = err; }
    assert(e, '应抛解析错误');
    assert.strictEqual(e.code, 1064, '应归 ER_PARSE_ERROR 1064, 实际 ' + e.code);
    assert(typeof e.position === 'number' && e.position > 0, '应带非零出错位置, 实际 ' + e.position);
    assert(/GARBAGE/.test(e.message), '消息应指向出错 token: ' + e.message);
    db.stop();
  });

  // ---------- F07：WebUI 枚举并可打开目录模式（hybrid/disk）库 ----------
  await t('audit14 F07 WebUI 列出目录库与单文件库，目录库表可经 /api/tables 打开', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsql-ui-pr08-'));
    // 旧版单文件库
    const seedFile = new Database(path.join(dir, 'legacy.json'));
    await seedFile.createTable('a', { id: { type: 'integer', primaryKey: true } });
    await seedFile.close();
    // 目录模式（hybrid）库
    const seedDir = new Database(path.join(dir, 'appdir'), { mode: 'hybrid' });
    await seedDir.createTable('users', { id: { type: 'integer', primaryKey: true }, name: { type: 'string' } });
    await seedDir.insert('users', [{ id: 1, name: 'Alice' }]);
    seedDir.stop();

    const ui = new WebUI({ port: 0, dataDir: dir, noAuth: true, host: '127.0.0.1' });
    const port = await ui.start();
    try {
      const dbs = await request(port, 'GET', '/api/databases');
      assert.strictEqual(dbs.status, 200, 'databases 应 200: ' + dbs.body);
      const dbNames = JSON.parse(dbs.body).databases.map(x => x.name);
      assert(dbNames.includes('appdir'), '应枚举目录库 appdir: ' + JSON.stringify(dbNames));
      assert(dbNames.includes('legacy'), '应枚举单文件库 legacy: ' + JSON.stringify(dbNames));

      const dirTables = await request(port, 'GET', '/api/tables?db=appdir');
      assert.strictEqual(dirTables.status, 200, '目录库表清单应 200, 实际 404: ' + dirTables.body);
      const dirTableNames = JSON.parse(dirTables.body).tables.map(x => x.name);
      assert.deepStrictEqual(dirTableNames, ['users'], '目录库应列出 users: ' + dirTables.body);

      const fileTables = await request(port, 'GET', '/api/tables?db=legacy');
      assert.strictEqual(fileTables.status, 200, '单文件库表清单应 200: ' + fileTables.body);
    } finally {
      await ui.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // ---------- A5：npm test 链每个 node 用例只编排一次 ----------
  await t('audit14 A5 scripts.test 中 node 用例条目无重复编排', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    const parts = pkg.scripts.test.split('&&').map(s => s.trim());
    const nodes = parts.filter(s => s.startsWith('node '));
    const count = {};
    for (const n of nodes) count[n] = (count[n] || 0) + 1;
    const dups = Object.entries(count).filter(([, v]) => v > 1);
    assert.deepStrictEqual(dups, [], '存在重复编排: ' + JSON.stringify(dups));
  });

  // ---------- C-03：README Disk 示例补 { mode: 'disk' } ----------
  await t('audit14 C-03 README Storage modes Disk 示例包含 mode: \'disk\'', () => {
    const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
    const diskLine = readme.split('\n').find(l => /^\|\s*Disk\s*\|/.test(l));
    assert(diskLine, '应存在 Disk 行');
    assert(/mode:\s*'disk'/.test(diskLine), 'Disk 行应带 mode: \'disk\': ' + diskLine);
  });

  // ---------- C-06：api-reference restore 文案与自动建表实现一致 ----------
  await t('audit14 C-06 api-reference 不再要求先 createTable；restore 对空库自动建表', async () => {
    const doc = fs.readFileSync(path.join(ROOT, 'doc', 'api-reference.md'), 'utf8');
    const restoreLine = doc.split('\n').find(l => l.includes('restore('));
    assert(restoreLine, '应存在 restore 小节');
    assert(/created automatically/i.test(restoreLine) && !/must (?:first )?call\s*`createTable`|only loads rows into \*\*existing\*\*/i.test(restoreLine),
      '文档应说明 restore 自动建表、不要求预先 createTable: ' + restoreLine);

    // 实现口径核对：空目标库直接 restore，表被自动创建并灌回行
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsql-restore-pr08-'));
    const backup = path.join(dir, 'bk.json');
    const src = new Database(':memory:');
    await src.createTable('users', { id: { type: 'integer', primaryKey: true }, name: { type: 'string' } });
    await src.insert('users', [{ id: 1, name: 'Alice' }]);
    src.backup(backup);
    src.stop();

    const dst = new Database(':memory:');
    assert.deepStrictEqual(await dst.getTables(), [], 'restore 前应为空库');
    dst.restore(backup);
    assert.deepStrictEqual(await dst.getTables(), ['users'], 'restore 后应自动建出 users');
    const rows = await dst.find('users', {});
    assert.strictEqual(rows.length, 1, '行应灌回');
    dst.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
})();
