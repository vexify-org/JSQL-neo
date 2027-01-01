/*
 * audit17 pr5 回归测试 —— CLI serve + API/子路径打包 5 条缺陷修复。
 *
 *   U2-03 / U7-03 (P2) `jsql serve --log` 不透传 MySQL/PG/Mongo 查询：onQuery 回调
 *     透传到 multiserver 的 MySQL/PG/Mongo handler（Redis 已有）；
 *   U7-01 (P2) 不带 --no-auth 的 serve，Mongo/Redis 未拒绝可读写：多协议服务默认认证
 *     闸门（独立 createRedisServer/createMongoServer 保持默认开放，不破坏 FAQ 与既有测试）；
 *   U1-01 (P2) `require/import('jsql-neo/lib/xql')` MODULE_NOT_FOUND：exports 补目录条目；
 *   U1-02 (P2) `db.export()` → `db.import()` 静默丢表丢行：import 对缺失表按行推断
 *     schema 自动建表并灌入，兼容旧格式 `{table: rows | {schema, rows}}`；
 *   U1-04 (P2) README insertColumns 示例 offsets 按字符而非 UTF-8 字节偏移：示例改为
 *     字节偏移 [0,5,8,14]，并实跑断言读回中文。
 *
 * 运行：NODE_PATH=<drivers/node_modules> node test/audit17-pr5-cli-api.test.js
 * 外部驱动（mysql2/pg/mongodb/ioredis）缺失时相应端到端用例 skip，不计失败。
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ROOT = path.join(__dirname, '..');

const Database = require('../lib/database.js');

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`ok - ${name}`); }
  catch (e) { failed++; console.error(`not ok - ${name}\n  ${(e && e.message) || e}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 外部驱动可选加载（与 audit12-pr09 同一口径）
let mysql2 = null, pgClient = null, mongodb = null, Redis = null;
try { mysql2 = require('mysql2/promise'); } catch (_) { /* skip */ }
try { pgClient = require('pg').Client; } catch (_) { /* skip */ }
try { mongodb = require('mongodb').MongoClient; } catch (_) { /* skip */ }
try { Redis = require('ioredis'); } catch (_) { /* skip */ }

const { createMultiServer } = require('../lib/multiserver.js');
const { createMongoServer } = require('../lib/mongo_server.js');
const { createRedisServer } = require('../lib/redis_server.js');

(async () => {
  // ---------- U1-01 [P2]：`jsql-neo/lib/xql` 子路径 CJS/ESM 均可解析 ----------
  await t('U1-01 exports 含 ./lib/xql 条目，CJS require.resolve 命中 index.js', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    assert.ok(pkg.exports['./lib/xql'], 'exports 应显式包含 ./lib/xql');
    assert.strictEqual(pkg.exports['./lib/xql'], './lib/xql/index.js');
    assert.ok(fs.existsSync(path.join(ROOT, 'lib', 'xql', 'index.js')));
  });

  await t('U1-01 模拟 node_modules 式解析：require/import jsql-neo/lib/xql 均成功', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'a17-pr5-xql-'));
    try {
      const nm = path.join(tmp, 'node_modules');
      fs.mkdirSync(nm, { recursive: true });
      fs.symlinkSync(ROOT, path.join(nm, 'jsql-neo'), 'dir');
      // CJS：经 exports 映射解析
      const req = require('module').createRequire(path.join(nm, 'jsql-neo', 'package.json'));
      const cjsPath = req.resolve('jsql-neo/lib/xql');
      assert.ok(cjsPath.endsWith(path.join('lib', 'xql', 'index.js')), cjsPath);
      const cjs = require(cjsPath);
      assert.ok(cjs.xql || cjs.Collection, 'CJS 应导出 xql/Collection');
      // ESM：在 tmp 目录放一个探针 .mjs，裸规格解析走 tmp/node_modules
      fs.writeFileSync(path.join(tmp, 'probe.mjs'),
        'export * from "jsql-neo/lib/xql";\n');
      const esm = await import(path.join(tmp, 'probe.mjs'));
      assert.ok(esm.xql || esm.Collection, 'ESM 应导出 xql/Collection');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  // ---------- U1-02 [P2]：export() → import() 往返自动建表，数据一致 ----------
  await t('U1-02 export() 行数组导入空库自动建表，往返数据一致', async () => {
    const db = new Database(':memory:');
    await db.createTable('users', {
      id: { type: 'integer', primaryKey: true },
      name: { type: 'string' },
      age: { type: 'integer' },
    });
    await db.insert('users', [
      { id: 1, name: 'Alice', age: 30 },
      { id: 2, name: 'Bob', age: 17 },
    ]);
    const exp = db.export();
    const db2 = new Database(':memory:');
    db2.import(exp);
    assert.deepStrictEqual(await db2.find('users', {}), await db.find('users', {}));
  });

  await t('U1-02 {schema, rows} 信封导入空库可恢复表结构与行', async () => {
    const db = new Database(':memory:');
    await db.createTable('users', {
      id: { type: 'integer', primaryKey: true },
      name: { type: 'string' },
    });
    await db.insert('users', [{ id: 1, name: 'X' }]);
    const envelope = {
      users: { schema: db.getTableSchema('users'), rows: db.getCommittedRows('users') },
    };
    const db2 = new Database(':memory:');
    db2.import(envelope);
    assert.deepStrictEqual(await db2.find('users', {}), await db.find('users', {}));
  });

  await t('U1-02 非数组行集合仍拒绝（#536 口径不回退）', () => {
    const db = new Database(':memory:');
    assert.throws(() => db.import({ t: 'corrupt' }), /expected an array/);
    assert.throws(() => db.import({ t: { rows: 'corrupt' } }), /expected an array/);
  });

  // ---------- U7-01 [P2]：多协议服务默认认证闸门 ----------
  await t('U7-01 多协议 serve 默认拒绝 Mongo 数据命令与 Redis 命令；握手/显式 noAuth 放行', () => {
    const ms = createMultiServer({ port: 0 });
    try {
      assert.strictEqual(ms.mongo.gateDefaultAuth, true);
      assert.strictEqual(ms.redis.gateDefaultAuth, true);
      // Mongo：未配置账号 + 默认闸门 → 数据命令 code 13，hello/ping 握手放行
      let denied = ms.mongo._authorize({}, 'find', { find: 'c' });
      assert.ok(denied && denied.code === 13, JSON.stringify(denied));
      assert.strictEqual(ms.mongo._authorize({}, 'hello', {}), null);
      // Redis：默认闸门下未认证命令回 NOAUTH
      const replies = [];
      ms.redis._send = (sock, val) => replies.push(val && val.message);
      ms.redis._handle({}, 'GET', ['k']);
      assert.ok(replies.some((m) => /NOAUTH/.test(m)), replies);
    } finally {
      ms.close();
    }
    // 显式 noAuth:true → 闸门关闭，与 MySQL/PG 口径一致
    const open = createMultiServer({ port: 0, noAuth: true });
    try {
      assert.strictEqual(open.mongo.noAuth, true);
      assert.strictEqual(open.redis.noAuth, true);
      assert.strictEqual(open.mongo._authorize({}, 'find', { find: 'c' }), null);
    } finally {
      open.close();
    }
  });

  await t('U7-01 独立 createMongoServer/createRedisServer 保持默认开放（FAQ 口径）', () => {
    const m = createMongoServer({});
    assert.strictEqual(m.gateDefaultAuth, false);
    assert.strictEqual(m._authorize({}, 'find', {}), null);
    const r = createRedisServer({});
    assert.strictEqual(r.gateDefaultAuth, false);
    assert.strictEqual(r.noAuth, false);
  });

  // ---------- U2-03 / U7-03 [P2]：onQuery 回调透传 ----------
  await t('U2-03/U7-03 MultiServer 把 onQuery 透传到 MySQL/PG/Mongo/Redis handler', () => {
    const logs = [];
    const ms = createMultiServer({ port: 0, onQuery: (q) => logs.push(q) });
    try {
      assert.strictEqual(ms.mysql.onQuery, ms.options.onQuery);
      assert.strictEqual(ms.pg.onQuery, ms.options.onQuery);
      assert.strictEqual(ms.mongo.onQuery, ms.options.onQuery);
      assert.strictEqual(ms.redis.onQuery, ms.options.onQuery);
      ms.mysql._logQuery('SELECT * FROM t1');
      ms.pg._logQuery('SELECT * FROM t1');
      ms.mongo._logCommand('find', { find: 't1' });
      assert.ok(logs.includes('SELECT * FROM t1'), logs);
      assert.ok(logs.some((l) => /find t1/i.test(l)), logs);
    } finally {
      ms.close();
    }
  });

  await t('U2-03/U7-03 端到端：serve --log 实测 MySQL/PG/Mongo 查询进入回调', async () => {
    if (!mysql2 || !mongodb) { console.log('skip: mysql2/mongodb 驱动不在 NODE_PATH'); return; }
    const logs = [];
    const ms = createMultiServer({
      port: 0, host: '127.0.0.1', noAuth: true,
      onQuery: (q) => logs.push(q),
    });
    await new Promise((r) => ms.listen(r));
    try {
      const port = ms.address.port;
      const c = await mysql2.createConnection({ host: '127.0.0.1', port, user: 'root' });
      await c.query('CREATE DATABASE IF NOT EXISTS app');
      await c.query('USE app');
      await c.query('CREATE TABLE IF NOT EXISTS t1 (id INT PRIMARY KEY, v VARCHAR(20))');
      await c.query("INSERT INTO t1 VALUES (1,'x')");
      await c.query('SELECT * FROM t1');
      await c.end();

      if (pgClient) {
        const p = new pgClient({ host: '127.0.0.1', port, user: 'postgres', database: 'app' });
        await p.connect();
        await p.query('SELECT * FROM t1');
        await p.end();
      }

      const mc = new mongodb(`mongodb://127.0.0.1:${port}/app?directConnection=true`, {
        serverSelectionTimeoutMS: 3000,
      });
      await mc.connect();
      await mc.db('app').collection('t1').find({}).toArray();
      await mc.close();

      await sleep(300);
      const text = logs.join('\n');
      assert.ok(/CREATE TABLE/.test(text), 'MySQL CREATE TABLE 应进日志: ' + text);
      assert.ok(/INSERT INTO/.test(text), 'MySQL INSERT 应进日志: ' + text);
      assert.ok(/SELECT/.test(text), 'SELECT 应进日志: ' + text);
      assert.ok(logs.some((l) => /find t1/i.test(l)), 'Mongo find 应进日志: ' + text);
    } finally {
      ms.close();
    }
  });

  // ---------- U1-04 [P2]：README insertColumns 示例字节偏移 ----------
  await t('U1-04 README insertColumns 示例 offsets 为 UTF-8 字节偏移且实跑读回多字节字符', async () => {
    const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
    const blocks = [...readme.matchAll(/```javascript\n([\s\S]*?)\n```/g)].map((m) => m[1]);
    const block = blocks.find((b) => /insertColumns\(/.test(b));
    assert.ok(block, 'README 应包含 insertColumns 示例代码块');
    const offs = /offsets: new Uint32Array\(\[([^\]]+)\]\)/.exec(block);
    const data = /Buffer\.from\('([^']+)'\)/.exec(block);
    assert.ok(offs && data, '示例应含 offsets 与 data');
    const offsets = offs[1].split(',').map((s) => Number(s.trim()));
    const buf = Buffer.from(data[1], 'utf8');
    // 末偏移等于缓冲字节总长；各偏移均在缓冲内
    assert.strictEqual(offsets[offsets.length - 1], buf.length);
    for (const o of offsets) assert.ok(o >= 0 && o <= buf.length);

    const { JSQL } = require('../lib/native_client.js');
    const db = new JSQL();
    await db.start();
    try {
      await db.createTable('users', { name: 'string', age: 'integer', score: 'float' });
      await db.insertColumns('users', {
        age: new Int32Array([30, 25, 41]),
        score: new Float64Array([1.5, 2.25, 3.75]),
        name: { offsets: new Uint32Array(offsets), data: buf },
      });
      const rows = await db.find('users', {});
      assert.deepStrictEqual(rows.map((r) => r.name), ['Alice', 'Bob', 'José']);
    } finally {
      await db.stop();
    }
  });

  console.log(`\nRESULT: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
