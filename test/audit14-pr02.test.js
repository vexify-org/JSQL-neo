/* audit14 PR02 回归测试：
   C-01 迁移 up() 失败后既有表数据行回滚，重跑不再撞 duplicate entry；
   C-05 restore() 多表装载失败补偿：新建表撤销、既有表行集合恢复；
   C-02 CLI 未知子命令 / 未知长旗标非 0 退出并给提示；
   C-07 `jsql bench` 非数字计数参数报错非 0 退出；
   C-04 CSV 往返 any 列结构化对象还原回对象。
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
const env = Object.assign({}, process.env, { JSQL_NO_STAR_NAG: '1', JSQL_OFFLINE: '1' });

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`ok - ${name}`); }
  catch (e) { failed++; console.error(`not ok - ${name}\n  ${(e && e.message) || e}`); }
}

const rmdir = (d) => { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* 忽略 */ } };
const cliSync = (args) => spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', env, timeout: 30000 });

(async () => {
  // ---------- C-01 [P2]：迁移 up() 失败后既有表数据行回滚，重跑抛原始错误而非 1062 ----------
  await t('audit14 C-01 迁移失败回滚既有表行集合，重跑不再撞 duplicate entry', async () => {
    const db = new Database(':memory:');
    db.addMigration({
      version: 1, name: 'init',
      up: async (d) => {
        await d.createTable('users', { id: { type: 'integer', primaryKey: true }, name: { type: 'string' } });
      },
      down: async (d) => { await d.dropTable('users'); },
    });
    db.addMigration({
      version: 2, name: 'seed-then-boom',
      up: async (d) => {
        await d.insert('users', [{ id: 1, name: 'seed-one' }, { id: 2, name: 'seed-two' }]);
        await d.query('ALTER TABLE users ADD COLUMN age INTEGER', { allowWrites: true });
        throw new Error('boom-after-seed');
      },
      down: async () => {},
    });

    await assert.rejects(() => db.migrate(), /boom-after-seed/);
  assert.deepStrictEqual(await db.find('users', {}), [], '失败后种子行应被回滚');

    await assert.rejects(() => db.migrate(), /boom-after-seed/);
    assert.deepStrictEqual(await db.find('users', {}), [], '重跑后行集合仍应干净');
    db.stop();
  });

  // ---------- C-05 [P3]：restore 中途失败补偿，半成品表/行不残留 ----------
  await t('audit14 C-05 restore 失败撤销新建表、回滚既有表行集合', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'a14-p02-c05-'));
    const backup = {
      __jsql_backup__: 1, version: 0,
      schema: {
        t1: { id: { type: 'integer', primaryKey: true }, v: { type: 'string' } },
        t2: { id: { type: 'integer', primaryKey: true }, v: { type: 'string', required: true } },
      },
      views: [], triggers: [], rowCounts: {}, checksums: {},
      tables: { t1: [{ id: 1, v: 'kept' }], t2: [{ id: 1, v: null }] },
    };
    const bf = path.join(dir, 'bk.json');
    fs.writeFileSync(bf, JSON.stringify(backup));

    // 空库：两张表都是本次新建，失败后都应撤销
    const db = new Database(':memory:');
    let threw = false;
    try { await db.restore(bf); } catch (e) { threw = true; }
    assert.ok(threw, 'restore 应拒绝违规行');
    assert.deepStrictEqual(await db.getTables(), [], '失败后不应残留新建表');
    db.stop();

    // 既有库：t1 原本有行，失败后应恢复原行而不是备份行
    const db2 = new Database(':memory:');
    await db2.createTable('t1', { id: { type: 'integer', primaryKey: true }, v: { type: 'string' } });
    await db2.insert('t1', { id: 1, v: 'original' });
    threw = false;
    try { await db2.restore(bf); } catch (e) { threw = true; }
    assert.ok(threw, 'restore 应拒绝违规行');
    assert.deepStrictEqual(await db2.find('t1', {}), [{ id: 1, v: 'original' }], '既有表行集合应回滚到备份前');
    db2.stop();
    rmdir(dir);
  });

  // ---------- C-04 [P3]：CSV 往返 any 列结构化对象还原 ----------
  await t('audit14 C-04 CSV 导入 any 列 JSON 载荷还原回对象，纯文本保持字符串', async () => {
    const schema = {
      id: { type: 'integer', primaryKey: true },
      any: { type: 'any' },
      obj: { type: 'object' },
    };
    const db = new Database(':memory:');
    await db.createTable('t', schema);
    await db.insert('t', [{ id: 1, any: { x: 1 }, obj: { y: 2 } }, { id: 2, any: 'plain text', obj: null }]);
    const csv = await migrate.exportTableToCSV(db, 't');

    const db2 = new Database(':memory:');
    await db2.createTable('t', schema);
    await migrate.importFromCSV(db2, 't', csv, { schema });
    const rows = await db2.find('t', {});
    assert.deepStrictEqual(rows[0].any, { x: 1 }, 'any 列对象应还原');
    assert.deepStrictEqual(rows[0].obj, { y: 2 });
    assert.strictEqual(rows[1].any, 'plain text', 'any 列纯文本仍为字符串');
    db.stop(); db2.stop();
  });

  // ---------- C-02 [P3]：CLI 未知命令 / 未知旗标非 0 退出 ----------
  await t('audit14 C-02 未知子命令非 0 退出并提示', async () => {
    const r = cliSync(['frobnicate']);
    assert.notStrictEqual(r.status, 0, '未知命令应非 0 退出: ' + r.stdout + r.stderr);
    assert.ok(/Unknown command/.test(r.stderr), 'stderr 应给未知命令提示: ' + r.stderr);
  });

  await t('audit14 C-02 未知长旗标非 0 退出并提示', async () => {
    const r = cliSync(['version', '--bogus-flag']);
    assert.notStrictEqual(r.status, 0, '未知旗标应非 0 退出: ' + r.stdout + r.stderr);
    assert.ok(/Unknown option/.test(r.stderr), 'stderr 应给未知旗标提示: ' + r.stderr);
  });

  // 降级 shim（@vexify-org/yaggs 未安装，JSQL_NO_YAGGS=1 强制走）同样要拦未知旗标：
  // 该路径此前 `cli.parser` 不存在，整个拦截被跳过，`jsql version --bogus-flag` 打印版本号并 exit 0。
  await t('audit14 C-02 降级 shim 路径未知长旗标同样非 0 退出', async () => {
    const r = spawnSync(process.execPath, [BIN, 'version', '--bogus-flag'], {
      encoding: 'utf8', timeout: 30000,
      env: Object.assign({}, env, { JSQL_NO_YAGGS: '1' }),
    });
    assert.notStrictEqual(r.status, 0, 'shim 路径未知旗标应非 0 退出: ' + r.stdout + r.stderr);
    assert.ok(/Unknown option: --bogus-flag/.test(r.stderr), 'shim 路径 stderr 应给未知旗标提示: ' + r.stderr);
  });

  await t('audit14 C-02 降级 shim 路径 version / --help 仍正常', async () => {
    const v = spawnSync(process.execPath, [BIN, 'version'], {
      encoding: 'utf8', timeout: 30000,
      env: Object.assign({}, env, { JSQL_NO_YAGGS: '1' }),
    });
    assert.strictEqual(v.status, 0, '版本命令应 exit 0: ' + v.stderr);
    assert.ok(/\d+\.\d+\.\d+/.test(v.stdout), '版本命令应打印版本号: ' + v.stdout);
  });

  // ---------- C-07 [P3]：bench 非数字计数参数报错，合法参数仍可跑 ----------
  await t('audit14 C-07 bench 非数字 --rows 非 0 退出', async () => {
    const r = cliSync(['bench', '--rows', 'abc']);
    assert.notStrictEqual(r.status, 0, '非法行数应非 0 退出: ' + r.stdout + r.stderr);
    assert.ok(/非法/.test(r.stderr), '应提示取值非法: ' + r.stderr);
  });

  await t('audit14 C-07 bench 非数字 --iterations 非 0 退出', async () => {
    const r = cliSync(['bench', '--rows', '3', '--iterations', 'xyz']);
    assert.notStrictEqual(r.status, 0, '非法轮数应非 0 退出: ' + r.stdout + r.stderr);
    assert.ok(/非法/.test(r.stderr), '应提示取值非法: ' + r.stderr);
  });

  await t('audit14 C-07 bench 合法计数参数正常跑通（回归保护）', async () => {
    const r = cliSync(['bench', '--rows', '3', '--iterations', '2']);
    assert.strictEqual(r.status, 0, '合法 bench 应退出 0: ' + r.stdout + r.stderr);
    assert.ok(/Inserted 3 rows/.test(r.stdout), '应插入 3 行: ' + r.stdout);
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error('FATAL', e); process.exit(1); });
