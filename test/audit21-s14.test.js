/* audit21 S14 回归测试 —— 类型声明 / 打包 / TUI / multiserver / 配置 / 更新器
 *
 * S14-01 (P3) v6.12 vectorSearch 未在 index.d.ts 声明。
 * S14-02 (P3) Database 漏标 updateByIds / removeByIds。
 * S14-03 (P3) Table 漏标 truncate / addColumn。
 * S14-04 (P3) Query 漏标 update / remove。
 * S14-05 (P3) BTree 漏标 size / entries / clear / rebuild / remove / greaterThanEqual / lessThanEqual。
 * S14-06 (P3) 四个 Server 类 address getter 未在 d.ts 声明。
 * S14-07 (P3) RedisServer.snapshotPath() 未声明。
 * S14-08 (P3) TUIShell d.ts 声明 start/stop，运行时实为 run/listen。
 * S14-09 (P3) bin/jsql 缺可执行位。
 * S14-10 (P3) updater --dry-run 本地依赖仍拼全局 -g 命令。
 * S14-11 (P3) isLocalDependency 不识别 scoped 布局 node_modules/@scope/pkg。
 * S14-12 (P3) multiserver 注册表库名 trim 口径不一致。
 * S14-13 (P3) star-nag 配置 ~/.jsqlmr 未收敛 0600。
 * S14-14 (P3) TUI \use 未校验 .. / 绝对路径，引擎可越出 dataDir。
 * S14-15 (P3) JSQL 接口漏标 createIndex / dropIndex / findByIdsRaw / lastFlushErrors。
 * S14-16 (P3) multiserver 嗅探把 Redis 首包 Buffer 经 utf8 往返，二进制字节损坏。
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const PKG = require(path.join(ROOT, 'index.js'));
const updater = require(path.join(ROOT, 'lib', 'updater'));
const multiserver = require(path.join(ROOT, 'lib', 'multiserver'));
const tui = require(path.join(ROOT, 'lib', 'tui'));
const starNag = require(path.join(ROOT, 'lib', 'star-nag'));

const dts = fs.readFileSync(path.join(ROOT, 'index.d.ts'), 'utf8');

function classBlock(name) {
  const re = new RegExp('export class ' + name + '\\b[^{]*\\{([\\s\\S]*?)\n  \\}');
  const m = dts.match(re);
  return m ? m[1] : '';
}
function declared(block, member) {
  return new RegExp('\\b' + member + '\\s*\\(').test(block);
}

let passed = 0, failed = 0;
const queue = [];
function t(name, fn) { queue.push([name, fn]); }
async function runOne(name, fn) {
  try { await fn(); passed++; console.log(`ok - ${name}`); }
  catch (e) { failed++; console.error(`not ok - ${name}\n  ${(e && e.stack) || e}`); }
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsql-a21-s14-'));

// ── S14-01 vectorSearch 类型声明 + 运行时存在 ───────────────────────────────
t('A21-S14-01 JSQL/Database 块声明 vectorSearch 且运行时为函数', () => {
  assert.ok(declared(classBlock('JSQL'), 'vectorSearch'), 'JSQL 块应声明 vectorSearch(...)');
  assert.ok(declared(classBlock('Database'), 'vectorSearch'), 'Database 块应声明 vectorSearch(...)');
  const jsqlProto = Object.getPrototypeOf(new PKG.JSQL(':memory:'));
  const dbProto = Object.getPrototypeOf(new PKG.Database(':memory:'));
  assert.strictEqual(typeof jsqlProto.vectorSearch, 'function');
  assert.strictEqual(typeof dbProto.vectorSearch, 'function');
});

// ── S14-02 Database.updateByIds / removeByIds ──────────────────────────────
t('A21-S14-02 Database 块声明 updateByIds/removeByIds 且批量写可用', async () => {
  const block = classBlock('Database');
  assert.ok(declared(block, 'updateByIds'), 'Database 块应声明 updateByIds(...)');
  assert.ok(declared(block, 'removeByIds'), 'Database 块应声明 removeByIds(...)');
  const db = new PKG.Database(':memory:');
  await db.createTable('t', { id: { type: 'integer', primaryKey: true }, v: { type: 'string' } });
  await db.insert('t', [{ id: 1, v: 'a' }, { id: 2, v: 'b' }]);
  const upd = await db.updateByIds('t', [[1, { v: 'A' }]]);
  assert.strictEqual(upd.ok, true);
  assert.strictEqual(upd.count, 1);
  const rm = await db.removeByIds('t', [2]);
  assert.strictEqual(rm.ok, true);
  assert.strictEqual(rm.count, 1);
});

// ── S14-03 Table.truncate / addColumn ────────────────────────────────────────
t('A21-S14-03 Table 块声明 truncate/addColumn 且原型为函数', () => {
  const block = classBlock('Table');
  assert.ok(declared(block, 'truncate'), 'Table 块应声明 truncate(...)');
  assert.ok(declared(block, 'addColumn'), 'Table 块应声明 addColumn(...)');
  assert.strictEqual(typeof PKG.Table.prototype.truncate, 'function');
  assert.strictEqual(typeof PKG.Table.prototype.addColumn, 'function');
});

// ── S14-04 Query.update / remove ───────────────────────────────────────────
t('A21-S14-04 Query 块声明 update/remove 且原型为函数', () => {
  const block = classBlock('Query');
  assert.ok(declared(block, 'update'), 'Query 块应声明 update(...)');
  assert.ok(declared(block, 'remove'), 'Query 块应声明 remove()');
  assert.strictEqual(typeof PKG.Query.prototype.update, 'function');
  assert.strictEqual(typeof PKG.Query.prototype.remove, 'function');
});

// ── S14-05 BTree 成员声明 + 行为冒烟 ────────────────────────────────────────
t('A21-S14-05 BTree 块声明 size/entries/clear/rebuild/remove/gte/lte 且可用', () => {
  const block = classBlock('BTree');
  for (const m of ['size', 'entries', 'clear', 'rebuild', 'remove', 'greaterThanEqual', 'lessThanEqual']) {
    assert.ok(new RegExp('\\b' + m + '\\b').test(block), `BTree 块应声明 ${m}`);
  }
  const bt = new PKG.BTree();
  bt.insert(10, 0);
  bt.insert(20, 1);
  bt.insert(30, 2);
  assert.strictEqual(bt.size, 3);
  assert.deepStrictEqual(bt.greaterThanEqual(20), [1, 2]);
  assert.deepStrictEqual(bt.lessThanEqual(20), [0, 1]);
  assert.strictEqual(bt.remove(20, 1), true);
  assert.strictEqual(bt.size, 2);
  const entries = bt.entries();
  assert.ok(Array.isArray(entries) && entries.length === 2);
  bt.clear();
  assert.strictEqual(bt.size, 0);
  bt.rebuild([{ k: 1 }, { k: 2 }], (r) => r.k);
  assert.strictEqual(bt.size, 2);
});

// ── S14-06 Server address getter 声明 ───────────────────────────────────────
t('A21-S14-06 四个 Server 块声明 readonly address 且原型为 getter', () => {
  for (const n of ['PgServer', 'MongoServer', 'MultiServer', 'RedisServer']) {
    const block = classBlock(n);
    assert.ok(/\breadonly\s+address\b/.test(block), `${n} 块应声明 readonly address`);
    const desc = Object.getOwnPropertyDescriptor(PKG[n].prototype, 'address');
    assert.ok(desc && (typeof desc.get === 'function' || typeof desc.value === 'function'), `${n} 应有 address getter`);
  }
});

// ── S14-07 RedisServer.snapshotPath ─────────────────────────────────────────
t('A21-S14-07 RedisServer 块声明 snapshotPath 且内存模式返回 null', () => {
  assert.ok(declared(classBlock('RedisServer'), 'snapshotPath'));
  assert.strictEqual(typeof PKG.RedisServer.prototype.snapshotPath, 'function');
  const r = new PKG.RedisServer({ dataDir: ':memory:' });
  assert.strictEqual(r.snapshotPath(), null);
});

// ── S14-08 TUIShell run/listen ─────────────────────────────────────────────
t('A21-S14-08 TUIShell 块声明 run/listen，不再声明 start/stop', () => {
  const block = classBlock('TUIShell');
  assert.ok(declared(block, 'run'), 'TUIShell 块应声明 run(...)');
  assert.ok(declared(block, 'listen'), 'TUIShell 块应声明 listen(...)');
  assert.ok(!/\bstart\s*\(/.test(block), 'TUIShell 块不应再声明 start(...)');
  assert.ok(!/\bstop\s*\(/.test(block), 'TUIShell 块不应再声明 stop(...)');
  const proto = PKG.TUIShell.prototype;
  assert.strictEqual(typeof proto.run, 'function');
  assert.strictEqual(typeof proto.listen, 'function');
  assert.strictEqual(typeof proto.start, 'undefined');
  assert.strictEqual(typeof proto.stop, 'undefined');
});

// ── S14-09 bin/jsql 可执行位 ───────────────────────────────────────────────
t('A21-S14-09 bin/jsql 与 bin/jsql-server 同为 0755 可执行位', () => {
  const jsql = fs.statSync(path.join(ROOT, 'bin', 'jsql'));
  const srv = fs.statSync(path.join(ROOT, 'bin', 'jsql-server'));
  assert.strictEqual(jsql.mode & 0o777, 0o755, 'bin/jsql 应为 0755');
  assert.strictEqual(srv.mode & 0o777, 0o755, 'bin/jsql-server 应为 0755');
});

// ── S14-10 updater dry-run 本地命令不带 -g ──────────────────────────────────
t('A21-S14-10 dryRun 本地依赖命令不带 -g（checkOnly 同口径回归）', async () => {
  const fetchImpl = async () => JSON.stringify({ version: '9.9.9' });
  const dry = await updater.runUpdate({ dryRun: true, global: false, localDependency: true, force: true, fetchImpl, npmView: false });
  assert.strictEqual(/install -g/.test(dry.command), false, `dry-run 命令不应含 -g: ${dry.command}`);
  assert.strictEqual(dry.command, 'npm install jsql-neo@9.9.9');
  const co = await updater.runUpdate({ checkOnly: true, global: false, localDependency: true, force: true, fetchImpl, npmView: false });
  assert.strictEqual(/install -g/.test(co.command), false, `checkOnly 命令不应含 -g: ${co.command}`);
});

// ── S14-11 isLocalDependency scoped 识别 ────────────────────────────────────
t('A21-S14-11 isLocalDependency 识别普通与 scoped 布局', () => {
  const plain = path.join('/opt/node_modules', 'jsql-neo');
  const scoped = path.join('/opt/node_modules', '@scope', 'jsql-neo');
  const outside = path.join('/opt/lib', 'jsql-neo');
  assert.strictEqual(updater.isLocalDependency(plain), true);
  assert.strictEqual(updater.isLocalDependency(scoped), true);
  assert.strictEqual(updater.isLocalDependency(outside), false);
});

// ── S14-12 multiserver 库名 trim 归一 ──────────────────────────────────────
t('A21-S14-12 注册表以 trim 后名字存取，dropDatabase 带空格名可命中', async () => {
  const ms = multiserver.createMultiServer({ dataDir: tmpDir, noAuth: true });
  try {
    await ms.mysql._getEngine(' db2 ');
    assert.deepStrictEqual([...ms._engines.keys()], ['db2'], '注册表 key 应为 trim 后的 db2');
    let dropErr = null;
    try { await ms.mysql.dropDatabase('db2 '); } catch (e) { dropErr = e.code || e.message; }
    assert.strictEqual(dropErr, null, `dropDatabase('db2 ') 不应报错: ${dropErr}`);
    assert.strictEqual(ms._engines.size, 0);
  } finally {
    ms.close();
  }
});

// ── S14-13 star-nag 配置 0600 ───────────────────────────────────────────────
t('A21-S14-13 star-nag 配置文件落盘即 0600', () => {
  const cfg = path.join(tmpDir, '.jsqlmr');
  const prev = process.env.JSQL_MR_PATH;
  process.env.JSQL_MR_PATH = cfg;
  try {
    starNag.setStarred(true);
    const mode = fs.statSync(cfg).mode & 0o777;
    assert.strictEqual(mode, 0o600, `配置权限应为 0600，实际 0${mode.toString(8)}`);
  } finally {
    if (prev === undefined) delete process.env.JSQL_MR_PATH;
    else process.env.JSQL_MR_PATH = prev;
  }
});

// ── S14-14 TUI \use 越界拒绝 ────────────────────────────────────────────────
t('A21-S14-14 \\use 拒绝 .. / 绝对路径，引擎不越出 dataDir', () => {
  const dataDir = fs.mkdtempSync(path.join(tmpDir, 'tui-'));
  const shell = new tui.TUIShell({ dataDir });
  const before = shell.dbName;
  shell._meta('\\use ../escaped-db', true);
  assert.strictEqual(shell.dbName, before, '越界库名不应切换当前库');
  assert.strictEqual(shell._engines.has('../escaped-db'), false, '不应为越界名开引擎');
  shell._meta('\\use /etc/abs-db', true);
  assert.strictEqual(shell.dbName, before, '绝对路径库名不应切换当前库');
  assert.throws(() => shell._openEngine('../x'), /EINVAL|Invalid database name/);
});

// ── S14-15 JSQL.createIndex/dropIndex/findByIdsRaw/lastFlushErrors ──────────
t('A21-S14-15 JSQL 块声明 createIndex/dropIndex/findByIdsRaw/lastFlushErrors', () => {
  const block = classBlock('JSQL');
  for (const m of ['createIndex', 'dropIndex', 'findByIdsRaw', 'lastFlushErrors']) {
    assert.ok(declared(block, m), `JSQL 块应声明 ${m}(...)`);
  }
  const proto = PKG.JSQL.prototype;
  for (const m of ['createIndex', 'dropIndex', 'findByIdsRaw', 'lastFlushErrors']) {
    assert.strictEqual(typeof proto[m], 'function', `JSQL 原型应有 ${m}`);
  }
});

// ── S14-16 Redis 嗅探首包 Buffer 原样透传 ──────────────────────────────────
t('A21-S14-16 multiserver 嗅探把首包 Buffer 原样传给 Redis handler', () => {
  const ms = multiserver.createMultiServer({ dataDir: ':memory:', noAuth: true });
  try {
    const frame = Buffer.concat([
      Buffer.from('*2\r\n$3\r\nSET\r\n$2\r\n', 'utf8'),
      Buffer.from([0xff, 0x00]),
      Buffer.from('\r\n', 'utf8'),
    ]);
    let captured = null;
    const orig = ms.redis._handleSocket.bind(ms.redis);
    ms.redis._handleSocket = (socket, first) => { captured = first; };
    ms._route({}, frame);
    ms.redis._handleSocket = orig;
    assert.ok(Buffer.isBuffer(captured), '传给 Redis handler 的首包应为 Buffer');
    assert.ok(frame.equals(captured), '首包字节应与原始 Buffer 一致，不得经 utf8 往返');
  } finally {
    ms.close();
  }
});

// ── 收尾清理 ────────────────────────────────────────────────────────────────
async function main() {
  for (const [name, fn] of queue) await runOne(name, fn);
  fs.rmSync(tmpDir, { recursive: true, force: true });
  console.log(`${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
main();
