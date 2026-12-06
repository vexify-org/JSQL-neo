// audit9 pr09 回归测试：A9-F#5, A9-F#6, A9-F#7, A9-G#2, A9-G#3
// nedb/multiserver/CLI/插件异步装载组 —— 全部经公共 API / 真实子进程断言外部可观测行为。
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { Database } = require('../index.js');
const { Datastore } = require('../lib/nedb_compat.js');
const { createMultiServer } = require('../lib/multiserver.js');

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`ok - ${name}`); }
  catch (e) { failed++; console.error(`not ok - ${name}\n  ${e && e.message}`); }
}

(async () => {
// ---------- A9-F#5：nedb $set 不可改写不可变 _id ----------
await t('audit9 A9-F#5 $set _id 抛错，原主键文档保留不动', async () => {
  const ds = new Datastore();
  await ds.insert({ _id: '1', n: 5 });
  let err = null;
  try { await ds.update({ _id: '1' }, { $set: { _id: 'zzz' } }); }
  catch (e) { err = e; }
  assert(err, '改写 _id 必须报错');
  const byOriginal = await ds.find({ _id: '1' });
  assert.strictEqual(byOriginal.length, 1, '原 _id 文档仍可按原主键查到');
  assert.strictEqual(byOriginal[0].n, 5);
  const all = await ds.find({});
  assert.strictEqual(all.length, 1);
  assert(!all.some(d => d._id === 'zzz'), '不得产生 _id=zzz 的新文档');
  await ds.stop();
});

// ---------- A9-F#6：multiserver listDatabases 不漏单文件库 ----------
await t('audit9 A9-F#6 listDatabases 同时列出目录库与 legacy 单文件库', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ms-a9pr09-'));
  fs.writeFileSync(path.join(dir, 'legacy'), JSON.stringify({}));
  fs.mkdirSync(path.join(dir, 'dir1'));
  const srv = createMultiServer({ port: 0, host: '127.0.0.1', dataDir: dir });
  const names = await srv.mysql.listDatabases();
  assert(names.includes('legacy'), '单文件 legacy 库必须出现在 listDatabases 中: ' + JSON.stringify(names));
  assert(names.includes('dir1'), '目录库仍应列出');
  const opened = srv.mysql._getEngine ? await srv.mysql._getEngine('legacy') : null;
  assert(opened, 'legacy 单文件库可按名字打开');
  srv.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---------- A9-F#7：CLI bench --n 0 不再回退到默认 10000 ----------
await t('audit9 A9-F#7 bench --n 0 生成 0 行（不回退默认 10000）', async () => {
  const bin = path.join(__dirname, '..', 'bin', 'jsql');
  const out = execFileSync(process.execPath, [bin, 'bench', '--n', '0', '--json'], {
    env: { ...process.env, JSQL_NO_STAR_NAG: '1' },
    encoding: 'utf8',
  });
  const report = JSON.parse(out.trim());
  assert.strictEqual(report.rows, 0, '显式 --n 0 应为 0 行');
  assert.strictEqual(report.inserted, 0);
  // 正向对照：显式小行数仍按指定值生成
  const out3 = execFileSync(process.execPath, [bin, 'bench', '--n', '3', '--json'], {
    env: { ...process.env, JSQL_NO_STAR_NAG: '1' },
    encoding: 'utf8',
  });
  const report3 = JSON.parse(out3.trim());
  assert.strictEqual(report3.rows, 3);
});

// ---------- A9-G#2：异步 install reject 透出拒绝并回滚登记 ----------
await t('audit9 A9-G#2 异步 install 拒绝被 await 捕获，插件/钩子/API 全量回滚', async () => {
  const db = new Database(':memory:', { modules: false });
  await db.start();
  const plugin = {
    name: 'bad-async',
    hooks: { beforeInsert(t, d) { /* 登记后必须被回滚 */ } },
    install() { return Promise.reject(new Error('async boom')); }
  };
  let rejected = null;
  try { await db.use(plugin); } catch (e) { rejected = e; }
  assert(rejected, 'use() 返回的 Promise 必须把拒绝透出');
  assert(/async boom/.test(rejected.message));
  assert.strictEqual(db._plugins.length, 0, '失败插件不得残留在 _plugins');
  assert.strictEqual((db._hooks.beforeInsert || []).length, 0, '钩子必须回滚');
  assert.strictEqual([...db._pluginApis.keys()].length, 0, 'API 注册表无残留');
  assert(db._lastPluginError, '拒绝错误应留痕到引擎，不得静默吞掉');
  await db.stop();
});

// ---------- A9-G#3：异步 install resolve 后登记在 await 点前完成 ----------
await t('audit9 A9-G#3 异步 install 成功后插件与 API 即时可用（无需 settle 等待）', async () => {
  const db = new Database(':memory:', { modules: false });
  await db.start();
  const plugin = {
    name: 'late',
    api: { ping: () => 'pong' },
    install() { return Promise.resolve(); }
  };
  const ret = db.use(plugin);
  // use() 对异步 install 返回 Promise<engine>，调用方 await 后登记即完成
  if (ret && typeof ret.then === 'function') await ret;
  assert.strictEqual(db._plugins.length, 1);
  assert(db.plugin('late'), '插件 API 已登记');
  assert.strictEqual(db.plugin('late').ping(), 'pong');
  await db.stop();
});

console.log(`${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
})();
