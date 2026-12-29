/*
 * audit15 PR06 回归测试：E-07 / E-08 / D-02 / D-05 / D-06
 *   node test/audit15-pr06.test.js
 *
 * 覆盖：
 *   E-07 sqlite 兼容层命名参数绑定对象键接受裸名 / `:n` / `@n` / `$n` 前缀形式。
 *   E-08 nedb 兼容层补 compactDatafile(cb) 真实方法，compaction() 别名保留。
 *   D-02 MySQL 会话系统变量默认值：time_zone=SYSTEM、character_set_server/database=utf8mb4、
 *        collation_server=utf8mb4_0900_ai_ci；会话 SET 覆盖路径不受影响。
 *   D-05 Redis MULTI 入队期 arity 校验：非法命令立即回 -ERR 且不入队，不进 EXEC 回复数组。
 *   D-06 MySQL 结果集列定义类型码：TIME=11、BIT=16、CHAR=254、VARBINARY=253+BINARY_FLAG。
 *
 * MySQL / Redis 用例需 mysql2 / ioredis 驱动；驱动不在 NODE_PATH 时该组 skip（不计失败）。
 */
const path = require('path');
const net = require('net');
const assert = require('assert');
const ROOT = path.join(__dirname, '..');
const { createMultiServer } = require(path.join(ROOT, 'index.js'));

const Database = require(path.join(ROOT, 'lib', 'sqlite_compat'));
const { Datastore } = require(path.join(ROOT, 'lib', 'nedb_compat'));

let mysql = null;
let mysqlAvailable = true;
try { mysql = require('mysql2/promise'); } catch (e) { mysqlAvailable = false; }

let redis = null;
let redisAvailable = true;
try { redis = require('ioredis'); } catch (e) { redisAvailable = false; }

let passed = 0;
let failed = 0;

async function t(name, fn) {
  try { await fn(); passed++; console.log(`ok - ${name}`); }
  catch (e) { failed++; console.error(`not ok - ${name}\n  ${(e && e.message) || e}`); }
}

async function freePort() {
  for (let i = 0; i < 16; i++) {
    const port = 3680 + Math.floor(Math.random() * 10);
    const probe = net.createServer();
    const ok = await new Promise((res) => {
      probe.once('error', () => res(false));
      probe.once('listening', () => res(true));
      probe.listen(port, '127.0.0.1');
    });
    await new Promise((res) => probe.close(res));
    if (ok) return port;
  }
  throw new Error('no free port in 3680-3689');
}

// RESP 编码（裸 socket 直连，不走 mock）
const enc = (parts) => '*' + parts.length + '\r\n' +
  parts.map(x => '$' + Buffer.byteLength(x) + '\r\n' + x + '\r\n').join('');

async function openRawRedis(port) {
  const sock = net.connect(port, '127.0.0.1');
  let buf = '';
  sock.on('data', d => { buf += d.toString(); });
  await new Promise((res, rej) => { sock.once('connect', res); sock.once('error', rej); });
  return {
    sock,
    send(parts) {
      buf = '';
      sock.write(enc(parts));
      return new Promise((res) => setTimeout(() => res(buf), 120));
    },
    close() { sock.end(); },
  };
}

(async () => {
  // ------------------------------------------------------------
  // E-07：sqlite 命名参数前缀键
  // ------------------------------------------------------------
  await t('E-07 裸名 / :n / @n / $n 绑定键均可命中命名参数', async () => {
    const db = new Database(':memory:');
    db.exec('CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT)');
    db.prepare('INSERT INTO users (name) VALUES (?)').run('Alice');

    const row = db.prepare('SELECT * FROM users WHERE name = :n').get({ n: 'Alice' });
    assert.strictEqual(row.name, 'Alice', '裸名键应命中');

    for (const key of [':n', '@n', '$n']) {
      const r = db.prepare('SELECT * FROM users WHERE name = :n').get({ [key]: 'Alice' });
      assert.strictEqual(r && r.name, 'Alice', `键 ${key} 应命中`);
    }
    db.close();
  });

  await t('E-07 裸名优先于带前缀键；未知参数仍报缺值', async () => {
    const db = new Database(':memory:');
    db.exec('CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT)');
    db.prepare('INSERT INTO users (name) VALUES (?)').run('Alice');
    // 优先级：裸名 → `:n` → `@n` → `$n`；同时给裸名与 `:n` 时裸名胜出
    const r = db.prepare('SELECT * FROM users WHERE name = :n').get({ n: 'Alice', ':n': 'Bob' });
    assert.strictEqual(r.name, 'Alice', '裸名应优先于 `:n` 前缀键');

    let missing = null;
    try { db.prepare('SELECT * FROM users WHERE name = :n').get({ n: 'Alice', '@n': 'Bob' }); }
    catch (e) { missing = e; }
    // 裸名已命中，这里不应抛；再单独验证未知键抛错
    assert.ok(!missing, '裸名命中时不应抛缺值');

    let err = null;
    try { db.prepare('SELECT * FROM users WHERE name = :n').get({ ':other': 'Alice' }); }
    catch (e) { err = e; }
    assert.ok(err, '未提供匹配键必须抛错');
    assert.ok(/No value for parameter/.test(err.message), '错误信息应指明缺参: ' + err.message);
    db.close();
  });

  // ------------------------------------------------------------
  // E-08：nedb compactDatafile
  // ------------------------------------------------------------
  await t('E-08 compactDatafile 为真实方法，callback/Promise 签名可用，compaction 别名保留', async () => {
    const ds = new Datastore({ filename: ':memory:' });
    await ds.loadDatabase();
    await ds.insert({ a: 1 });

    assert.strictEqual(typeof ds.compactDatafile, 'function', 'compactDatafile 应为 function');
    assert.strictEqual(typeof ds.compaction, 'function', 'compaction 别名应保留');

    // Promise 签名
    await ds.compactDatafile();
    // NeDB 风格 callback 签名
    await new Promise((res, rej) => ds.compactDatafile(err => (err ? rej(err) : res())));
    // 旧别名仍可调用
    await ds.compaction();
    await ds.stop();
  });

  // ------------------------------------------------------------
  // D-02：MySQL 系统变量默认值 + 会话覆盖
  // ------------------------------------------------------------
  if (!mysqlAvailable) {
    console.log('skipped: mysql2 驱动不在 NODE_PATH，D-02/D-06 用例跳过');
  } else {
    await t('D-02 未 SET 的系统变量返回官方默认值（SYSTEM/utf8mb4/utf8mb4/0900_ai_ci）', async () => {
      const port = await freePort();
      const srv = createMultiServer({ port, host: '127.0.0.1', dataDir: ':memory:', noAuth: true });
      await new Promise((res, rej) => srv.listen((e) => (e ? rej(e) : res())));
      let conn;
      try {
        conn = await mysql.createConnection({ host: '127.0.0.1', port, user: 'root' });
        const [tz] = await conn.query('SELECT @@time_zone AS tz');
        assert.strictEqual(tz[0].tz, 'SYSTEM', `time_zone 应为 SYSTEM，实得 ${tz[0].tz}`);

        const [cs] = await conn.query(
          "SELECT @@character_set_server AS c, @@character_set_database AS d, @@collation_server AS col");
        assert.strictEqual(cs[0].c, 'utf8mb4', `character_set_server 应为 utf8mb4，实得 ${cs[0].c}`);
        assert.strictEqual(cs[0].d, 'utf8mb4', `character_set_database 应为 utf8mb4，实得 ${cs[0].d}`);
        assert.strictEqual(cs[0].col, 'utf8mb4_0900_ai_ci', `collation_server 应为 utf8mb4_0900_ai_ci，实得 ${cs[0].col}`);
      } finally {
        if (conn) await conn.end();
        await new Promise((res) => srv.close(() => res()));
      }
    });

    await t('D-02 会话内 SET time_zone 覆盖仍生效（默认值路径不影响覆盖）', async () => {
      const port = await freePort();
      const srv = createMultiServer({ port, host: '127.0.0.1', dataDir: ':memory:', noAuth: true });
      await new Promise((res, rej) => srv.listen((e) => (e ? rej(e) : res())));
      let conn;
      try {
        conn = await mysql.createConnection({ host: '127.0.0.1', port, user: 'root' });
        await conn.query("SET time_zone = 'UTC'");
        const [tz] = await conn.query('SELECT @@time_zone AS tz');
        assert.strictEqual(tz[0].tz, 'UTC', `会话覆盖后应为 UTC，实得 ${tz[0].tz}`);
      } finally {
        if (conn) await conn.end();
        await new Promise((res) => srv.close(() => res()));
      }
    });
  }

  // ------------------------------------------------------------
  // D-06：MySQL 标量类型码 / 标志位
  // ------------------------------------------------------------
  if (mysqlAvailable) {
    await t('D-06 TIME=11 / BIT=16 / CHAR=254 / VARBINARY=253+BINARY_FLAG，值往返保真', async () => {
      const port = await freePort();
      const srv = createMultiServer({ port, host: '127.0.0.1', dataDir: ':memory:', noAuth: true });
      await new Promise((res, rej) => srv.listen((e) => (e ? rej(e) : res())));
      let conn;
      try {
        conn = await mysql.createConnection({ host: '127.0.0.1', port, user: 'root' });
        await conn.query('DROP TABLE IF EXISTS tm');
        await conn.query('CREATE TABLE tm (t TIME, b BIT(4), c CHAR(6), v VARBINARY(16), s VARCHAR(8))');
        await conn.query("INSERT INTO tm VALUES ('05:06:07', 5, 'abc', 'abcd', 'var')");
        const [rows, fields] = await conn.query('SELECT * FROM tm');
        assert.strictEqual(rows[0].t, '05:06:07');
        assert.strictEqual(Number(rows[0].b), 5);
        assert.strictEqual(rows[0].c, 'abc');
        // R18-D5：VARBINARY/BINARY 列改为原始字节通道（charset 63），驱动返回 Buffer
        assert.ok(Buffer.isBuffer(rows[0].v), 'VARBINARY 应返回原始字节 Buffer');
        assert.strictEqual(rows[0].v.toString('utf8'), 'abcd');

        const byName = Object.fromEntries(fields.map(f => [f.name, f]));
        assert.strictEqual(byName.t.columnType, 11, 'TIME 类型码应为 11');
        assert.strictEqual(byName.b.columnType, 16, 'BIT 类型码应为 16');
        assert.strictEqual(byName.c.columnType, 254, 'CHAR 类型码应为 254');
        assert.strictEqual(byName.v.columnType, 253, 'VARBINARY 类型码应为 253');
        assert.ok((byName.v.flags & 0x0080) !== 0, 'VARBINARY 应置 BINARY_FLAG(0x80)');
        // VARCHAR 非二进制：253 且不带 BINARY_FLAG
        assert.strictEqual(byName.s.columnType, 253, 'VARCHAR 类型码应为 253');
        assert.strictEqual(byName.s.flags & 0x0080, 0, 'VARCHAR 不应置 BINARY_FLAG');
      } finally {
        if (conn) await conn.end();
        await new Promise((res) => srv.close(() => res()));
      }
    });
  }

  // ------------------------------------------------------------
  // D-05：Redis MULTI 入队期 arity 校验（裸 RESP 真实 socket）
  // ------------------------------------------------------------
  if (!redisAvailable) {
    console.log('skipped: ioredis 驱动不在 NODE_PATH，D-05 用例跳过');
  } else {
    await t('D-05 MULTI 内 arity 非法命令立即回 -ERR，不入队，EXEC 数组不含该错误元素', async () => {
      const port = await freePort();
      const srv = createMultiServer({ port, host: '127.0.0.1', dataDir: ':memory:', noAuth: true });
      await new Promise((res, rej) => srv.listen((e) => (e ? rej(e) : res())));
      let raw;
      try {
        raw = await openRawRedis(port);
        await raw.send(['MULTI']);
        // SADD 只给 key、缺 member：arity 非法，入队期即拒
        const bad = await raw.send(['SADD', 's1']);
        assert.ok(bad.includes('-ERR wrong number of arguments for \'sadd\' command'),
          `应立即回 arity 错误，实得 ${JSON.stringify(bad)}`);
        // 合法命令仍入队
        assert.strictEqual((await raw.send(['SET', 'a', '1'])).trim(), '+QUEUED');
        // EXEC 回复数组只含已合法入队命令的结果（本例仅 [OK]），无错误元素
        const exec = await raw.send(['EXEC']);
        assert.strictEqual(exec, '*1\r\n$2\r\nOK\r\n', `EXEC 回复数组应仅 1 个成功结果，实得 ${JSON.stringify(exec)}`);
        assert.ok(!exec.includes('-ERR'), 'EXEC 数组不应出现错误元素');
        // 入队失败的命令未写入，SET 已入队并生效
        const got = await raw.send(['GET', 'a']);
        assert.strictEqual(got, '$1\r\n1\r\n');
      } finally {
        if (raw) raw.close();
        await new Promise((res) => srv.close(() => res()));
      }
    });

    await t('D-05 MULTI 合法批次正常入队，EXEC 逐条返回成功（ioredis 真实驱动）', async () => {
      const port = await freePort();
      const srv = createMultiServer({ port, host: '127.0.0.1', dataDir: ':memory:', noAuth: true });
      await new Promise((res, rej) => srv.listen((e) => (e ? rej(e) : res())));
      let r;
      try {
        r = new redis({ host: '127.0.0.1', port, lazyConnect: true });
        await r.connect();
        const results = await r.multi()
          .sadd('s2', 'm1')
          .set('b', '2')
          .exec();
        assert.strictEqual(results.length, 2);
        assert.strictEqual(results[0][0], null, 'SADD 不应报错');
        assert.strictEqual(results[0][1], 1);
        assert.strictEqual(results[1][0], null, 'SET 不应报错');
        assert.strictEqual(results[1][1], 'OK');
        assert.strictEqual(await r.get('b'), '2');
        assert.ok(await r.sismember('s2', 'm1'));
      } finally {
        if (r) await r.disconnect();
        await new Promise((res) => srv.close(() => res()));
      }
    });
  }

  console.log(`${passed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
})().catch((e) => { console.error(e); process.exit(1); });
