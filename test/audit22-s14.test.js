/* audit22 S14 回归测试（A22-S14-01 .. A22-S14-16，去重剔除 05/10/15）
 *
 * 每条用例名带对应缺陷 ID；以本 worktree 源码为准（require('../index.js') / '../lib/...'）。
 * 仅使用 Node 内置模块 + 仓库自身代码；临时目录用后即清，服务器走动态端口并在结束关闭。
 * 覆盖：index.d.ts 类型声明对齐运行时、主入口 Connection/Pool 导出、JSQL 选项落盘、
 * MultiServer 关闭释放 Mongo 定时器/连接/游标、守护进程 safety 默认口径与死配置键、
 * CLI 子路径 require 无副作用、migrate 工具方法声明。
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const pkg = require(path.join(ROOT, 'index.js'));
const { JSQL, Database, MysqlServer, RedisServer, migrate } = pkg;
const { createMultiServer } = require('../lib/multiserver.js');

const dts = fs.readFileSync(path.join(ROOT, 'index.d.ts'), 'utf8');
const jsqlServerSrc = fs.readFileSync(path.join(ROOT, 'bin', 'jsql-server'), 'utf8');
const cliSrc = fs.readFileSync(path.join(ROOT, 'bin', 'jsql'), 'utf8');

let passed = 0;
let failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`ok - ${name}`); }
  catch (e) { failed++; console.error(`not ok - ${name}\n  ${(e && e.stack) || e}`); }
}

function blockOf(regex) {
  const m = dts.match(regex);
  assert.ok(m, `d.ts 未匹配到块: ${regex}`);
  return m[0];
}

(async () => {
  // A22-S14-01：d.ts 声明的顶层 Connection/Pool 类必须从主入口解构导出。
  await t('A22-S14-01 主入口导出 Connection / Pool', () => {
    assert.strictEqual(typeof pkg.Connection, 'function', 'pkg.Connection 应是类');
    assert.strictEqual(typeof pkg.Pool, 'function', 'pkg.Pool 应是类');
    assert.ok(pkg.Connection !== undefined && pkg.Pool !== undefined);
  });

  // A22-S14-02：DatabaseOptions 声明运行时读取的 pretty / maxVersions / modules。
  await t('A22-S14-02 DatabaseOptions 声明 pretty/maxVersions/modules', () => {
    const block = blockOf(/export interface DatabaseOptions[\s\S]*?\n  \}/);
    for (const opt of ['pretty', 'maxVersions', 'modules']) {
      assert.ok(new RegExp('\\b' + opt + '\\?').test(block), `DatabaseOptions 缺 ${opt}`);
    }
    const db = new Database(':memory:', { pretty: true, maxVersions: 7, modules: false });
    assert.strictEqual(db._maxVersions, 7);
    assert.strictEqual(db._autoPlugins, false);
    db.close();
  });

  // A22-S14-03：JSQL 接口补齐事务别名族 / scheduleFlush / emit / runHook / plugin。
  await t('A22-S14-03 JSQL 接口声明事务别名族与钩子方法', () => {
    const block = blockOf(/export class JSQL \{[\s\S]*?\n  \}/);
    const declared = new Set([...block.matchAll(/^\s{4}([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/gm)].map((x) => x[1]));
    const probe = ['beginTransaction', 'beginTx', 'commit', 'commitTx', 'rollback', 'rollbackTx',
      'scheduleFlush', 'emit', 'runHook', 'plugin'];
    for (const name of probe) {
      assert.ok(declared.has(name), `JSQL d.ts 缺方法 ${name}`);
      assert.strictEqual(typeof JSQL.prototype[name], 'function', `运行时原型缺 ${name}`);
    }
  });

  // A22-S14-04：Database.getTables()/getTableSchema() 同步返回，d.ts 不得标 Promise。
  await t('A22-S14-04 Database getTables/getTableSchema 同步签名', async () => {
    const block = blockOf(/export class Database \{[\s\S]*?\n  \}/);
    assert.ok(!/getTables\(\): Promise<string\[\]>/.test(block), 'getTables 不应标 Promise');
    assert.ok(!/getTableSchema\([^)]*\): Promise<Schema \| null>/.test(block), 'getTableSchema 不应标 Promise');
    const db = new Database(':memory:');
    await require('../index.js').executeSQL(db, 'CREATE TABLE t (a INTEGER)');
    const tables = db.getTables();
    const schema = db.getTableSchema('t');
    assert.ok(Array.isArray(tables), 'getTables 同步返回数组');
    assert.ok(!(tables && typeof tables.then === 'function'), 'getTables 不得返回 Promise');
    assert.ok(schema && typeof schema === 'object', 'getTableSchema 同步返回对象');
    assert.ok(!(schema && typeof schema.then === 'function'), 'getTableSchema 不得返回 Promise');
    assert.deepStrictEqual(tables, ['t']);
    db.close();
  });

  // A22-S14-06：new JSQL({ dataDir, persistence, dbName }) 生效，stop() 后目录存在落盘文件。
  await t('A22-S14-06 JSQL dataDir/persistence/dbName 选项落盘', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsql-s14-06-'));
    let db;
    try {
      db = new JSQL({ dataDir: dir, persistence: true, dbName: 'foo' });
      await db.start();
      await db.query('CREATE TABLE t (a INTEGER)');
      await db.insert('t', { a: 1 });
      await db.stop();
      const files = fs.readdirSync(dir);
      assert.ok(files.length > 0, `dataDir 应存在落盘文件，实际: ${JSON.stringify(files)}`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // A22-S14-07：MultiServer.close() 关闭内置 MongoServer，定时器清除、连接/游标集清空。
  await t('A22-S14-07 MultiServer.close() 释放 Mongo 定时器与游标集', async () => {
    const srv = createMultiServer({ port: 0, host: '127.0.0.1', noAuth: true });
    await new Promise((res, rej) => srv.listen((err) => (err ? rej(err) : res())));
    assert.ok(!!srv.mongo._cursorTimer, 'listen 后 Mongo 游标清扫定时器应存在');
    await new Promise((res) => srv.close(res));
    assert.strictEqual(srv.mongo._cursorTimer, null, 'close() 后 Mongo 定时器应被清除');
    assert.strictEqual(srv.mongo._sockets.size, 0, 'Mongo 内部连接集应清空');
    assert.strictEqual(srv.mongo._cursors.size, 0, 'Mongo 游标集应清空');
  });

  // A22-S14-08：MysqlServerOptions 声明 user/password/idleTimeout/maxPacketSize。
  await t('A22-S14-08 MysqlServerOptions 声明认证与超时/包长选项', () => {
    const block = blockOf(/export interface MysqlServerOptions[\s\S]*?\n  \}/);
    for (const opt of ['user', 'password', 'idleTimeout', 'maxPacketSize']) {
      assert.ok(new RegExp('\\b' + opt + '\\?').test(block), `MysqlServerOptions 缺 ${opt}`);
    }
    const srv = new MysqlServer({ user: 'u', password: 'p', idleTimeout: 5000, maxPacketSize: 999 });
    assert.strictEqual(srv.user, 'u');
    assert.strictEqual(srv.password, 'p');
    assert.strictEqual(srv.idleTimeout, 5000);
    assert.strictEqual(srv.maxPacketSize, 999);
  });

  // A22-S14-09：RedisServerOptions 声明 auth/noAuth/databases/缓冲/长度上限选项。
  await t('A22-S14-09 RedisServerOptions 声明认证/容量/缓冲选项', () => {
    const block = blockOf(/export interface RedisServerOptions[\s\S]*?\n  \}/);
    for (const opt of ['auth', 'noAuth', 'databases', 'maxBufferSize', 'maxBulkLength', 'maxMultiBulkLength']) {
      assert.ok(new RegExp('\\b' + opt + '\\?').test(block), `RedisServerOptions 缺 ${opt}`);
    }
    const srv = new RedisServer({
      auth: { u: 'p' }, noAuth: true, databases: 8,
      maxBufferSize: 1024, maxBulkLength: 2048, maxMultiBulkLength: 4,
    });
    assert.ok(srv.auth);
    assert.strictEqual(srv.noAuth, true);
    assert.strictEqual(srv.databaseCount, 8);
    assert.strictEqual(srv.maxBufferSize, 1024);
    assert.strictEqual(srv.maxBulkLength, 2048);
    assert.strictEqual(srv.maxMultiBulkLength, 4);
  });

  // A22-S14-11：守护进程 safety 默认口径与 MySQL 协议层一致（均为显式 === true，缺省 false）。
  await t('A22-S14-11 守护进程 safety 默认与协议层口径一致', () => {
    const safetyLine = jsqlServerSrc.split('\n').find((l) => /safety:\s*cfg\.safety/.test(l));
    assert.ok(safetyLine, 'jsql-server 应存在 safety 配置行');
    assert.ok(/cfg\.safety\s*===\s*true/.test(safetyLine), '守护进程应使用 `cfg.safety === true`');
    assert.ok(!/cfg\.safety\s*!==\s*false/.test(safetyLine), '守护进程不得再用 `!== false`（缺省 true）');
    // 对照协议层口径
    const mysqlSrc = fs.readFileSync(path.join(ROOT, 'lib', 'mysql_server.js'), 'utf8');
    assert.ok(/this\.safety\s*=\s*options\.safety\s*===\s*true/.test(mysqlSrc), 'MySQL 协议层保持 === true 口径');
  });

  // A22-S14-12：守护进程不再从 JSON 配置读取不可承载函数的 onSecurityEvent 死键。
  await t('A22-S14-12 守护进程移除 onSecurityEvent 死配置键', () => {
    assert.ok(!/onSecurityEvent/.test(jsqlServerSrc), 'jsql-server 不应再读取 onSecurityEvent 配置键');
  });

  // A22-S14-13：CLI 子路径带 require.main 守卫，require 不触发命令分发副作用。
  await t('A22-S14-13 bin/jsql 带 require.main 守卫，require 无分发副作用', () => {
    assert.ok(/require\.main\s*===\s*module/.test(cliSrc), 'bin/jsql 应存在 require.main === module 守卫');
    // 直接运行（require.main === module）路径：未知命令应被拦截退出 1，验证守卫未误伤 CLI。
    const bad = spawnSync(process.execPath, [path.join(ROOT, 'bin', 'jsql'), '__audit22_unknown_cmd__'], {
      env: Object.assign({}, process.env, { JSQL_NO_STAR_NAG: '1' }),
      encoding: 'utf8',
    });
    assert.notStrictEqual(bad.status, 0, '直接运行 CLI 时未知命令应被非 0 拦截');
    // 模块引入路径：在子进程里 require 脚本本体，确认不按 argv 分发。
    const probe = path.join(os.tmpdir(), `jsql-s14-13-${Date.now()}.js`);
    fs.writeFileSync(probe, `
      process.argv = ['node', '${path.join(ROOT, 'bin', 'jsql').replace(/\\/g, '/')}', '__audit22_unknown_cmd__'];
      require(${JSON.stringify(path.join(ROOT, 'bin', 'jsql'))});
      console.log('REQUIRED');
    `, 'utf8');
    const mod = spawnSync(process.execPath, [probe], {
      env: Object.assign({}, process.env, { JSQL_NO_STAR_NAG: '1' }),
      encoding: 'utf8',
    });
    fs.rmSync(probe, { force: true });
    assert.strictEqual(mod.status, 0, `require 不应退出非 0，stderr: ${mod.stderr}`);
    assert.match(mod.stdout, /REQUIRED/, 'require 应正常返回，未触发命令分发');
    assert.ok(!/Unknown command/.test(mod.stderr), 'require 不应报 Unknown command');
  });

  // A22-S14-14：MigrateTools 声明 csvLine/parseCSVStream/iterateTable。
  await t('A22-S14-14 MigrateTools 声明 csvLine/parseCSVStream/iterateTable', () => {
    const block = blockOf(/interface MigrateTools[\s\S]*?\n  \}/);
    for (const name of ['csvLine', 'parseCSVStream', 'iterateTable']) {
      assert.ok(new RegExp('\\b' + name + '\\s*\\(').test(block), `MigrateTools 缺 ${name}`);
      assert.strictEqual(typeof migrate[name], 'function', `migrate 运行时缺 ${name}`);
    }
    assert.strictEqual(migrate.csvLine([1, 'x,y'], ['a', 'b']), '1,"x,y"');
    const gen = migrate.parseCSVStream('a,b\n1,2');
    assert.strictEqual(typeof gen.next, 'function', 'parseCSVStream 返回生成器');
    const probeDb = new Database(':memory:');
    const n = migrate.iterateTable(probeDb, 't', { chunkSize: 10 }, () => {});
    assert.ok(n && typeof n.then === 'function', 'iterateTable 返回 Promise');
    n.catch(() => {}).finally(() => probeDb.close());
  });

  // A22-S14-16：JSQL 构造函数 d.ts 声明字符串路径重载，运行时支持 new JSQL(':memory:')。
  await t('A22-S14-16 JSQL 构造函数字符串路径重载声明且运行时可用', () => {
    const block = blockOf(/export class JSQL \{[\s\S]*?\n  \}/);
    const ctor = block.match(/constructor\([^)]*\)/)[0];
    assert.ok(/string/.test(ctor), `constructor 应声明 string 重载: ${ctor}`);
    const jsql = new JSQL(':memory:');
    assert.ok(jsql instanceof JSQL, 'new JSQL(\':memory:\') 不应抛错');
  });

  console.log(`\nRESULT: ${passed} passed, ${failed} failed`);
  process.exitCode = failed > 0 ? 1 : 0;
})().catch((e) => { console.error(e); process.exit(1); });
