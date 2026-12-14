/* ---- audit15 pr07：D-01 ENUM 线协议元数据 / D-03 pg_catalog 系统目录 /
 * D-04 Redis WATCH 乐观锁 / E-03 Mongo 事务不支持错误 / C-01 autocommit 隐式事务
 *
 * 各条正反用例均走公共 API / 真实 socket；驱动不在 NODE_PATH 时整组跳过，不计失败。
 * 端口区间 3690–3699。
 */
const path = require('path');
const net = require('net');
const assert = require('assert');
const ROOT = path.join(__dirname, '..');
const { createMultiServer } = require(path.join(ROOT, 'lib', 'multiserver.js'));
const { Database } = require(path.join(ROOT, 'index.js'));
const { executeSQL } = require(path.join(ROOT, 'lib', 'sql.js'));

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log('ok - ' + name); }
  catch (e) { failed++; console.error('not ok - ' + name + '\n  ' + ((e && e.message) || e)); }
}

// 驱动按需加载；缺失则对应用例 skip。
let mysql = null, pg = null, mongo = null;
try { mysql = require('mysql2/promise'); } catch (e) { mysql = null; }
try { pg = require('pg'); } catch (e) { pg = null; }
try { mongo = require('mongodb'); } catch (e) { mongo = null; }

async function freePort() {
  for (let i = 0; i < 16; i++) {
    const port = 3690 + Math.floor(Math.random() * 10);
    const probe = net.createServer();
    const ok = await new Promise((res) => {
      probe.once('error', () => res(false));
      probe.once('listening', () => res(true));
      probe.listen(port, '127.0.0.1');
    });
    await new Promise((res) => probe.close(res));
    if (ok) return port;
  }
  throw new Error('no free port in 3690-3699');
}

async function listenRandom(opts) {
  const port = await freePort();
  const srv = createMultiServer({ ...opts, port, host: '127.0.0.1' });
  await new Promise((res, rej) => srv.listen((e) => (e ? rej(e) : res())));
  return srv;
}

// Redis 裸 RESP 助手：编码命令 / 读取整段回复。
const encResp = (parts) => '*' + parts.length + '\r\n' +
  parts.map(x => '$' + Buffer.byteLength(x) + '\r\n' + x + '\r\n').join('');

function redisConnect(port) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1');
    let buf = '';
    sock.on('data', d => { buf += d.toString(); });
    sock.once('connect', () => resolve({
      sock,
      read: () => { const out = buf; buf = ''; return out; },
      send: async (parts) => {
        buf = '';
        sock.write(encResp(parts));
        await new Promise(r => setTimeout(r, 100));
        return buf;
      }
    }));
    sock.once('error', reject);
  });
}

(async () => {
  // ------------------------------------------------------------
  // D-01：MySQL ENUM 列线协议通告 STRING(254) + ENUM_FLAG(0x100)，
  // 列长为成员长度和；DESCRIBE 回显 enum('x','y')。
  // ------------------------------------------------------------
  if (mysql) {
    await t('D-01 ENUM 列：类型 254 / ENUM_FLAG 0x100 / 列长 2，DESCRIBE 回显 enum(...)', async () => {
      const srv = await listenRandom({ dataDir: ':memory:', noAuth: true });
      let conn;
      try {
        conn = await mysql.createConnection({ host: '127.0.0.1', port: srv.address.port, user: 'root' });
        await conn.query('DROP TABLE IF EXISTS te');
        await conn.query("CREATE TABLE te (e ENUM('x','y'), id INT PRIMARY KEY AUTO_INCREMENT)");
        await conn.query("INSERT INTO te VALUES ('x', 1)");
        const [rows, fields] = await conn.query('SELECT * FROM te');
        assert.deepStrictEqual(rows, [{ e: 'x', id: 1 }]);
        const f = fields.find(x => x.name === 'e');
        assert.strictEqual(f.columnType, 254, 'ENUM 列类型码应为 MYSQL_TYPE_STRING(254)');
        assert.strictEqual(f.flags & 0x0100, 0x0100, 'ENUM 列应置 ENUM_FLAG(0x100)');
        assert.strictEqual(f.columnLength, 2, '列长应为成员字符串长度和(1+1=2)');
        const [desc] = await conn.query('DESCRIBE te');
        const eCol = desc.find(r => r.Field === 'e');
        assert.strictEqual(eCol.Type, "enum('x','y')", 'DESCRIBE Type 应为 enum(\'x\',\'y\')');
      } finally {
        if (conn) await conn.end();
        await new Promise(r => srv.close(r));
      }
    });

    await t('D-01 反例：普通整型列不置 ENUM_FLAG，类型码仍为 LONG(3)', async () => {
      const srv = await listenRandom({ dataDir: ':memory:', noAuth: true });
      let conn;
      try {
        conn = await mysql.createConnection({ host: '127.0.0.1', port: srv.address.port, user: 'root' });
        await conn.query('DROP TABLE IF EXISTS ti');
        await conn.query('CREATE TABLE ti (id INT PRIMARY KEY AUTO_INCREMENT, n INT)');
        await conn.query('INSERT INTO ti VALUES (1, 7)');
        const [, fields] = await conn.query('SELECT * FROM ti');
        const id = fields.find(x => x.name === 'id');
        assert.strictEqual(id.columnType, 3);
        assert.strictEqual(id.flags & 0x0100, 0, '整型列不应带 ENUM_FLAG');
      } finally {
        if (conn) await conn.end();
        await new Promise(r => srv.close(r));
      }
    });
  } else {
    console.log('  (skip: mysql2 驱动不可用，D-01 用例跳过)');
  }

  // ------------------------------------------------------------
  // D-03：pg_catalog.pg_class / pg_namespace 只读系统目录，
  // psql \dt 等效 JOIN 查询能列出用户表。
  // ------------------------------------------------------------
  if (pg) {
    await t('D-03 pg_catalog.pg_class 可内省；JOIN pg_namespace 的 \\dt 等效查询列出用户表', async () => {
      const srv = await listenRandom({ dataDir: ':memory:', noAuth: true });
      const c = new pg.Client({ host: '127.0.0.1', port: srv.address.port, database: 'default', user: 'root' });
      try {
        await c.connect();
        await c.query('DROP TABLE IF EXISTS pc');
        await c.query('CREATE TABLE pc (i int)');
        // information_schema 既有路径不受影响
        const info = await c.query(`SELECT table_name FROM information_schema.tables WHERE table_name='pc'`);
        assert.deepStrictEqual(info.rows, [{ table_name: 'pc' }]);
        const cat = await c.query(`SELECT relname, relkind FROM pg_catalog.pg_class WHERE relname='pc'`);
        assert.strictEqual(cat.rows.length, 1);
        assert.strictEqual(cat.rows[0].relname, 'pc');
        assert.strictEqual(cat.rows[0].relkind, 'r');
        const dt = await c.query(`SELECT c.relname, c.relkind, n.nspname
          FROM pg_catalog.pg_class c
          JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
          WHERE c.relkind IN ('r','p','')`);
        const mine = dt.rows.filter(r => r.relname === 'pc');
        assert.strictEqual(mine.length, 1);
        assert.strictEqual(mine[0].nspname, 'public');
      } finally {
        await c.end();
        await new Promise(r => srv.close(r));
      }
    });

    await t('D-03 反例：pg_catalog 目录不被当成跨库缺表 42P01', async () => {
      const srv = await listenRandom({ dataDir: ':memory:', noAuth: true });
      const c = new pg.Client({ host: '127.0.0.1', port: srv.address.port, database: 'default', user: 'root' });
      try {
        await c.connect();
        const r = await c.query(`SELECT oid, nspname FROM pg_catalog.pg_namespace WHERE nspname='public'`);
        assert.strictEqual(r.rows.length, 1);
      } finally {
        await c.end();
        await new Promise(r => srv.close(r));
      }
    });
  } else {
    console.log('  (skip: pg 驱动不可用，D-03 用例跳过)');
  }

  // ------------------------------------------------------------
  // D-04：Redis WATCH/UNWATCH + EXEC 乐观锁。
  // 监视键被改写后 EXEC 回 Null Array(*-1)；无冲突事务正常提交。
  // ------------------------------------------------------------
  await t('D-04 WATCH/UNWATCH 回 +OK；监视键冲突时 EXEC 回 Null Array(*-1)', async () => {
    const srv = await listenRandom({ dataDir: ':memory:', noAuth: true });
    try {
      const cli = await redisConnect(srv.address.port);
      assert.strictEqual(await cli.send(['WATCH', 'k']), '+OK\r\n');
      assert.strictEqual(await cli.send(['UNWATCH']), '+OK\r\n');
      assert.strictEqual(await cli.send(['WATCH', 'a', 'b']), '+OK\r\n');
      // 重新 WATCH k，随后被另一路写入改写，EXEC 必须中止事务。
      await cli.send(['WATCH', 'k']);
      await cli.send(['SET', 'k', '1']);
      await cli.send(['MULTI']);
      await cli.send(['SET', 'k', '2']);
      const execReply = await cli.send(['EXEC']);
      assert.strictEqual(execReply, '*-1\r\n', '冲突 EXEC 应回 Null Array(*-1)');
      cli.sock.end();
    } finally {
      await new Promise(r => srv.close(r));
    }
  });

  await t('D-04 反例：无外部改写时被监视键所在事务正常提交', async () => {
    const srv = await listenRandom({ dataDir: ':memory:', noAuth: true });
    try {
      const cli = await redisConnect(srv.address.port);
      await cli.send(['WATCH', 'a']);
      await cli.send(['MULTI']);
      await cli.send(['SET', 'a', 'x']);
      const execReply = await cli.send(['EXEC']);
      assert.ok(execReply.startsWith('*1\r\n'), '干净事务 EXEC 应回数组: ' + execReply);
      const get = await cli.send(['GET', 'a']);
      assert.strictEqual(get, '$1\r\nx\r\n');
      cli.sock.end();
    } finally {
      await new Promise(r => srv.close(r));
    }
  });

  // ------------------------------------------------------------
  // E-03：Mongo 会话/事务控制命令回 IllegalOperation(20) "transactions not supported"。
  // ------------------------------------------------------------
  if (mongo) {
    await t('E-03 commit/abort/startSession 回 code 20 IllegalOperation；普通写入不受影响', async () => {
      const srv = await listenRandom({ dataDir: ':memory:', noAuth: true });
      const client = new mongo.MongoClient('mongodb://127.0.0.1:' + srv.address.port + '/probe');
      try {
        await client.connect();
        const db = client.db('probe');
        for (const cmd of ['commitTransaction', 'abortTransaction', 'startSession']) {
          let err = null;
          try { await db.command({ [cmd]: 1 }); } catch (e) { err = e; }
          assert.ok(err, cmd + ' 必须报错');
          assert.strictEqual(err.code, 20, cmd + ' 错误码应为 20 IllegalOperation');
          assert.strictEqual(err.codeName, 'IllegalOperation');
          assert.ok(/transactions not supported/i.test(err.message), '文案应为 transactions not supported');
        }
        // 反例：普通单文档写入仍自动落库（可重试写入不被误拒）
        await db.collection('tx').insertOne({ a: 1 });
        const rows = await db.collection('tx').find().toArray();
        assert.strictEqual(rows.length, 1);
      } finally {
        await client.close();
        await new Promise(r => srv.close(r));
      }
    });
  } else {
    console.log('  (skip: mongodb 驱动不可用，E-03 用例跳过)');
  }

  // ------------------------------------------------------------
  // C-01：SET autocommit=0 写进隐式事务，ROLLBACK 撤销；autocommit=1 恢复自动提交。
  // ------------------------------------------------------------
  await t('C-01 autocommit=0 隐式事务可回滚；autocommit=1 新写自动落盘', async () => {
    const db = new Database(':memory:');
    try {
      const Q = (sql) => executeSQL(db, sql, { safety: false });
      await Q('CREATE TABLE t (id INT PRIMARY KEY, v TEXT)');
      await Q('SET autocommit = 0');
      assert.strictEqual(db.hasActiveTx(), false, 'SET 当下不应已有活动事务');
      await Q("INSERT INTO t VALUES (1,'x')");
      assert.strictEqual(db.hasActiveTx(), true, 'autocommit=0 后写应进入隐式事务');
      let rows = (await Q('SELECT id,v FROM t')).rows;
      assert.deepStrictEqual(rows, [[1, 'x']]);
      db.rollback();
      rows = (await Q('SELECT id,v FROM t')).rows;
      assert.deepStrictEqual(rows, [], 'ROLLBACK 应撤销隐式事务内写入');

      await Q('SET autocommit = 1');
      await Q("INSERT INTO t VALUES (2,'y')");
      try { db.rollback(); } catch (e) { /* 无活动事务，忽略 */ }
      rows = (await Q('SELECT id,v FROM t')).rows;
      assert.deepStrictEqual(rows, [[2, 'y']], 'autocommit=1 后写入应自动落盘');
    } finally {
      await db.close();
    }
  });

  console.log(`${passed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
})().catch((e) => { console.error('FATAL', e); process.exit(1); });
