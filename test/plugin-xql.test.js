/*
 * xql 插件测试：把 JSQL 表加载成 XQL 集合，写入自动失效重建。
 *
 * 验证点：
 *   1. 标准 SQL 与管道式语法都能查询 JSQL 表
 *   2. 索引（hash / range）在查询前生效且结果不变
 *   3. 插入 / 更新 / 删除后缓存失效，查询反映最新数据
 *   4. 便捷 API（load / refresh / tables / collection / clear / index）
 *   5. 未加载且 autoLoad=false 时报错
 *   6. native 引擎（可用时）同样工作
 */
const path = require('path');
const fs = require('fs');
const os = require('os');
const ROOT = path.join(__dirname, '..');
const { Database } = require(path.join(ROOT, 'index.js'));
const plugins = require(path.join(ROOT, 'lib/plugins'));
const xqlPlugin = plugins.xql;

let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('[OK]  ', name); }
  else { fail++; console.log('[FAIL]', name, extra !== undefined ? '-> ' + JSON.stringify(extra).slice(0, 140) : ''); }
}
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const USER_SCHEMA = {
  id: { type: 'integer' },
  name: { type: 'string' },
  age: { type: 'integer' },
  score: { type: 'integer' },
};

async function makeDb(Engine, opts) {
  const db = new Engine(':memory:', { modules: false });
  await db.start();
  db.use(xqlPlugin(opts || {}));
  await db.createTable('users', USER_SCHEMA);
  await db.insert('users', [
    { id: 1, name: 'ann', age: 25, score: 90 },
    { id: 2, name: 'bob', age: 17, score: 70 },
    { id: 3, name: 'cat', age: 34, score: 55 },
    { id: 4, name: 'dan', age: 17, score: null },
  ]);
  return db;
}

async function testEngine(Engine, label) {
  console.log(`\n===== ${label} =====`);

  const db = await makeDb(Engine);

  console.log('\n--- 查询（标准 SQL）---');
  const rows = await db.xql('SELECT name FROM users WHERE age > 18 ORDER BY name');
  ok('age > 18 排序返回', eq(rows, [{ name: 'ann' }, { name: 'cat' }]), rows);

  console.log('\n--- 查询（管道式）---');
  const pipe = await db.xql('FROM users |> WHERE age > 18 |> SELECT name |> ORDER BY name');
  ok('管道式与标准 SQL 等价', eq(pipe, rows), pipe);

  console.log('\n--- 索引 ---');
  db.xqlIndex('users', 'id');
  db.xqlIndex('users', 'score', 'range');
  const coll = db.xqlCollection('users');
  ok('集合已建 id hash 索引', !!(coll && coll._indexes.has('id')));
  ok('集合已建 score range 索引', !!(coll && coll._indexes.has('score')));
  const eqById = await db.xql('SELECT id FROM users WHERE id = 2');
  ok('hash 索引点查', eq(eqById, [{ id: 2 }]), eqById);
  const rng = await db.xql('SELECT id FROM users WHERE score >= 70 ORDER BY id');
  ok('range 索引范围查', eq(rng, [{ id: 1 }, { id: 2 }]), rng);
  ok('index 记录在 tables 里', db.xqlTables().includes('users'));

  console.log('\n--- 写入失效 ---');
  await db.insert('users', [{ id: 5, name: 'eve', age: 40, score: 88 }]);
  const afterIns = await db.xql('SELECT name FROM users WHERE id = 5');
  ok('插入后立即可见（缓存重建）', eq(afterIns, [{ name: 'eve' }]), afterIns);

  await db.updateById('users', 2, { age: 99 });
  const afterUpd = await db.xql('SELECT name FROM users WHERE age > 98');
  ok('更新后立即可见', eq(afterUpd, [{ name: 'bob' }]), afterUpd);

  await db.removeById('users', 1);
  const afterDel = await db.xql('SELECT name FROM users WHERE id = 1');
  ok('删除后不可见', eq(afterDel, []), afterDel);

  console.log('\n--- 便捷 API ---');
  const t = await db.xqlLoad('users');
  ok('load 返回集合', t && t.size === 4, t && t.size);
  const r = await db.xqlRefresh('users');
  ok('refresh 重建', r && r.size === 4);
  ok('tables() 有 users', db.xqlTables().includes('users'));
  ok('collection() 取到', db.xqlCollection('users') === r);
  db.xqlClear('users');
  ok('clear 后 collection 为空', db.xqlCollection('users') === null);
  ok('clear 后 tables 为空', !db.xqlTables().includes('users'));
  const auto = await db.xql('SELECT name FROM users WHERE age > 18 ORDER BY name');
  ok('clear 后再查自动重载', eq(auto, [{ name: 'bob' }, { name: 'cat' }, { name: 'eve' }]), auto);

  await db.stop();
}

async function testAutoLoadOff() {
  console.log('\n===== autoLoad=false =====');
  const db = new Database(':memory:', { modules: false });
  await db.start();
  db.use(xqlPlugin({ autoLoad: false }));
  await db.createTable('users', USER_SCHEMA);
  await db.insert('users', [{ id: 1, name: 'ann', age: 25, score: 90 }]);
  let threw = false;
  try { await db.xql('SELECT name FROM users'); } catch (e) { threw = /未加载/.test(e.message); }
  ok('autoLoad=false 未加载报错', threw);
  await db.xqlLoad('users');
  const r = await db.xql('SELECT name FROM users');
  ok('显式 load 后可查', eq(r, [{ name: 'ann' }]), r);
  await db.stop();
}

async function testTableName() {
  console.log('\n===== 显式数据源 opts.table =====');
  const db = new Database(':memory:', { modules: false });
  await db.start();
  db.use(xqlPlugin());
  await db.createTable('users', USER_SCHEMA);
  await db.insert('users', [{ id: 1, name: 'ann', age: 25, score: 90 }]);
  const r = await db.xql('SELECT name FROM users WHERE age > 18', { table: 'users' });
  ok('opts.table 指定源', eq(r, [{ name: 'ann' }]), r);
  await db.stop();
}

async function testInstalledPluginAutoLoad() {
  console.log('\n===== 注册表插件自动加载（entry 仓库相对路径 + 根级文件）=====');
  const os = require('os');
  const fs = require('fs');
  const home = os.homedir();
  const name = '_xqltest_registry';
  const dir = path.join(home, '.jsql', 'plugins', name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'index.js'),
    "module.exports = { name: '" + name + "', install(engine) { engine.__xqltest = true; } };\n");
  fs.writeFileSync(path.join(dir, 'manifest.json'),
    JSON.stringify({ name, version: '1.0.0', entry: 'plugins/' + name + '/index.js', files: [] }));
  try {
    const db = new Database(':memory:', { modules: true });
    await db.start();
    ok('仓库相对 entry + 根级 index.js 能自动加载', db.__xqltest === true);
    await db.stop();
  } finally {
    try { fs.rmSync(path.join(home, '.jsql', 'plugins', name), { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

// audit7 H7-50：install 同步抛错时，已 expose 的 API 与私有 store 不能残留为孤儿条目。
async function testInstallSyncRollback() {
  console.log('\n===== audit7 H7-50 install 同步抛错回滚 API/store =====');
  const db = new Database(':memory:', { modules: false });
  await db.start();
  const plugin = {
    name: 'orphan-bad',
    install(engine, ctx) {
      ctx.expose({ hello: () => 'world' });
      ctx.store.set('k', 1);
      throw new Error('boom in install');
    }
  };
  let threw = false;
  try { db.use(plugin); } catch (e) { threw = /boom in install/.test(e.message); }
  ok('同步抛错被 rethrow', threw);
  ok('_plugins 未登记', db._plugins.length === 0);
  ok('_pluginApis 无残留', [...db._pluginApis.keys()].length === 0);
  ok('_pluginStores 无残留', [...db._pluginStores.keys()].length === 0);
  ok('db.plugin(name) 取不到孤儿 API', db.plugin('orphan-bad') === null);
  await db.stop();
}

// audit7 H7-51：install 返回拒绝 Promise 时必须走同一套回滚，且不能产生悬空 unhandledRejection。
async function testInstallAsyncRejectRollback() {
  console.log('\n===== audit7 H7-51 install 异步拒绝回滚 =====');
  const db = new Database(':memory:', { modules: false });
  await db.start();
  let unhandled = 0;
  const onUnhandled = (e) => { unhandled++; };
  process.on('unhandledRejection', onUnhandled);
  try {
    const plugin = {
      name: 'async-bad',
      install() { return Promise.reject(new Error('async boom')); },
      hooks: { beforeInsert(t, d) { /* 登记后应被回滚 */ } }
    };
    db.use(plugin);
    // 等待拒绝 Promise 结算，异步回滚在 microtask 中完成
    await new Promise(r => setTimeout(r, 30));
    ok('异步失败后 _plugins 未登记', db._plugins.length === 0);
    ok('异步失败后钩子已回滚', (db._hooks.beforeInsert || []).length === 0);
    ok('异步失败后 API 注册表无残留', [...db._pluginApis.keys()].length === 0);
    ok('异步失败后私有 store 无残留', [...db._pluginStores.keys()].length === 0);
    ok('无悬空 unhandledRejection', unhandled === 0);
  } finally {
    process.removeListener('unhandledRejection', onUnhandled);
  }
  await db.stop();
}

// audit7 H7-52：restore() / import() 整表批量装载必须失效插件侧缓存（xql 不读陈旧快照）。
async function testRestoreImportInvalidatesXql() {
  console.log('\n===== audit7 H7-52 restore/import 钩子与缓存失效 =====');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'a7-pr8-'));

  // restore 路径
  {
    const db = new Database(':memory:', { modules: false });
    await db.start();
    db.use(xqlPlugin());
    await db.createTable('t', { id: { type: 'integer', primaryKey: true }, v: { type: 'string' } });
    await db.insert('t', [{ id: 1, v: 'a' }, { id: 2, v: 'b' }]);
    await db.xql('FROM t |> SELECT id, v'); // 预热缓存
    const backup = path.join(dir, 'backup.json');
    fs.writeFileSync(backup, JSON.stringify({ t: [{ id: 9, v: 'restored' }] }));
    db.restore(backup);
    const after = await db.xql('FROM t |> SELECT id, v');
    ok('restore 后 xql 读到恢复后的新行', eq(after, [{ id: 9, v: 'restored' }]), after);
    await db.stop();
  }

  // import 路径
  {
    const db = new Database(':memory:', { modules: false });
    await db.start();
    db.use(xqlPlugin());
    await db.createTable('t', { id: { type: 'integer', primaryKey: true }, v: { type: 'string' } });
    await db.insert('t', [{ id: 1, v: 'a' }]);
    await db.xql('FROM t |> SELECT id'); // 预热缓存
    db.import({ t: [{ id: 7, v: 'imported' }] });
    const after = await db.xql('FROM t |> SELECT id, v');
    ok('import 后 xql 读到导入后的新行', eq(after, [{ id: 7, v: 'imported' }]), after);
    await db.stop();
  }
  fs.rmSync(dir, { recursive: true, force: true });
}

// audit7 H7-54：文档承诺的 jsql.mod 构建器必须注入 vm 沙箱，模块可按构建器格式注册。
async function testModBuilderApi() {
  console.log('\n===== audit7 H7-54 jsql.mod 构建器注入沙箱 =====');
  const { ModuleManager } = require(path.join(ROOT, 'lib', 'mod.js'));
  const dir = fs.mkdtempSync(path.join(__dirname, '.tmp-a7pr8-'));
  try {
    const modFile = path.join(dir, 'builder-mod.js');
    fs.writeFileSync(modFile, [
      "jsql.mod.nameset('builder-mod');",
      "jsql.mod.on('beforeInsert', (t, d) => d);",
      "module.exports = { name: 'builder-mod' };",
      ''
    ].join('\n'), 'utf8');
    const cfg = path.join(dir, 'config.json');
    const mgr = new ModuleManager(cfg);
    mgr.add(modFile);
    const loaded = mgr.get('builder-mod');
    ok('构建器 nameset 注册模块名', loaded.name === 'builder-mod');
    ok('构建器 on() 收集到钩子', Array.isArray(loaded.hooks.beforeInsert) && loaded.hooks.beforeInsert.length === 1);

    mgr.enable('builder-mod');
    const db = new Database(':memory:', { modules: false });
    await db.start();
    mgr.applyTo(db);
    ok('构建器模块应用到引擎', db._plugins.some(p => p.name === 'builder-mod'));
    ok('构建器登记的钩子已生效', (db._hooks.beforeInsert || []).length === 1);
    await db.stop();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// audit7 H7-56：PG SSLRequest / CancelRequest 保留长度必须嗅探为 pg，不能兜底到 Redis。
async function testSniffPgControlMessages() {
  console.log('\n===== audit7 H7-56 MultiServer 嗅探 PG 控制消息 =====');
  const { sniffProtocol } = require(path.join(ROOT, 'lib', 'multiserver.js'));
  const be32 = (n) => { const b = Buffer.alloc(4); b.writeInt32BE(n, 0); return b; };
  ok('PG 启动包长度 → pg', sniffProtocol(be32(1966)) === 'pg');
  ok('PG SSLRequest 80877103 → pg', sniffProtocol(be32(80877103)) === 'pg');
  ok('PG CancelRequest 80877102 → pg', sniffProtocol(be32(80877102)) === 'pg');
  ok('Redis PING → redis', sniffProtocol(Buffer.from('PING\r\n')) === 'redis');
}

(async () => {
  await testEngine(Database, 'Database (Pure JS)');
  await testAutoLoadOff();
  await testTableName();
  await testInstalledPluginAutoLoad();
  await testInstallSyncRollback();
  await testInstallAsyncRejectRollback();
  await testRestoreImportInvalidatesXql();
  await testModBuilderApi();
  await testSniffPgControlMessages();

  // native 引擎（Linux 上可用；Android 等平台无二进制时跳过）
  try {
    const Native = require(path.join(ROOT, 'lib/native_client')).JSQL;
    if (typeof Native === 'function') {
      await testEngine(Native, 'NativeJSQL (Rust)');
    } else {
      console.log('\n[native] JSQL export not a constructor, skip');
    }
  } catch (e) {
    console.log('\n[native] 不可用，跳过:', e.message.slice(0, 80));
  }

  console.log(`\n=== pass ${pass}  fail ${fail} ===`);
  process.exit(fail ? 1 : 0);
})();
