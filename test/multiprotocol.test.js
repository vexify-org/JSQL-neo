/**
 * 单端口多协议回归测试
 *
 * 校验 README 里「One Port」这条承诺：
 *   1. 同一个 TCP 端口按首包嗅探到 MySQL / PostgreSQL / MongoDB / Redis
 *   2. 静默连接（MySQL 客户端等服务器先握手）按 idleProtocol 兜底
 *   3. `jsql serve` 默认启动多协议服务器，`--mysql-only` 保留单协议行为
 *
 * 全部使用原始 socket，不依赖 mysql2 / pg / mongodb / ioredis。
 */
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');
const { createMultiServer, sniffProtocol } = require('../lib/multiserver');
const { bsonDocument } = require('../lib/mongo_server');
const { createMysqlServer } = require('../lib/mysql_server');
const { createRedisServer } = require('../lib/redis_server');
const Cache = require('../lib/cache.js');

let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('[OK]   ' + name); }
  else { fail++; console.log('[FAIL] ' + name + (extra !== undefined ? ' → ' + JSON.stringify(extra) : '')); }
}

function connect(port) {
  return new Promise((resolve, reject) => {
    const s = net.connect(port, '127.0.0.1', () => resolve(s));
    s.on('error', reject);
  });
}

function readSome(socket, ms = 1500) {
  return new Promise((resolve) => {
    let buf = Buffer.alloc(0);
    const done = () => { clearTimeout(t); socket.removeListener('data', onData); resolve(buf); };
    const onData = (c) => { buf = Buffer.concat([buf, c]); };
    const t = setTimeout(done, ms);
    socket.on('data', onData);
  });
}

function redisEncode(arr) {
  const parts = ['*' + arr.length + '\r\n'];
  for (const a of arr) {
    const b = Buffer.from(String(a), 'utf8');
    parts.push('$' + b.length + '\r\n' + b.toString('utf8') + '\r\n');
  }
  return Buffer.concat(parts.map(p => Buffer.from(p, 'utf8')));
}

function mysqlFrame(payload, seq) {
  const h = Buffer.alloc(4);
  h.writeUIntLE(payload.length, 0, 3);
  h[3] = seq;
  return Buffer.concat([h, payload]);
}

function makeMysqlReader(sock) {
  let buf = Buffer.alloc(0);
  let waiters = [];
  const pump = () => {
    while (waiters.length && buf.length >= 4) {
      const len = buf.readUIntLE(0, 3);
      if (buf.length < 4 + len) break;
      waiters.shift().resolve({ seq: buf[3], payload: buf.slice(4, 4 + len) });
      buf = buf.slice(4 + len);
    }
  };
  sock.on('data', c => { buf = Buffer.concat([buf, c]); pump(); });
  return () => new Promise(resolve => {
    const timer = setTimeout(() => {
      const i = waiters.indexOf(w);
      if (i >= 0) waiters.splice(i, 1);
      resolve(null);
    }, 2000);
    const w = { resolve: v => { clearTimeout(timer); resolve(v); } };
    waiters.push(w); pump();
  });
}

function mongoHello() {
  const payload = bsonDocument({ hello: 1, helloOk: true, $db: 'admin' });
  const head = Buffer.alloc(16);
  head.writeInt32LE(16 + 4 + 1 + payload.length, 0);
  head.writeInt32LE(1, 4);
  head.writeInt32LE(0, 8);
  head.writeInt32LE(2013, 12);
  return Buffer.concat([head, Buffer.alloc(4), Buffer.from([0]), payload]);
}

async function main() {
  console.log('--- 首包嗅探 ---');
  ok('PG StartupMessage 判为 pg', sniffProtocol(Buffer.from([0, 0, 0, 60, 0, 3, 0, 0])) === 'pg');
  ok('MySQL 握手版本判为 mysql', sniffProtocol(Buffer.from([0x0a, 0x38, 0x2e, 0x30])) === 'mysql');
  ok('RESP 数组判为 redis', sniffProtocol(Buffer.from('*1\r\n$4\r\nPING\r\n')) === 'redis');
  {
    const m = mongoHello();
    ok('Mongo OP_MSG 判为 mongo', sniffProtocol(m) === 'mongo');
  }

  console.log('\n--- 同一端口四协议 ---');
  const srv = createMultiServer({ port: 0, host: '127.0.0.1', noAuth: true });
  await new Promise((r) => srv.listen(r));
  const port = srv.address.port;
  ok('监听成功', port > 0, port);

  {
    const s = await connect(port);
    const buf = await readSome(s);
    s.destroy();
    ok('MySQL 静默连接收到握手包', buf.length > 5 && buf[4] === 0x0a, buf.slice(0, 8).toString('hex'));
    ok('握手包含服务器版本', buf.includes(Buffer.from('jsql-neo')));
  }

  {
    const s = await connect(port);
    const ssl = Buffer.alloc(8);
    ssl.writeInt32BE(8, 0);
    ssl.writeInt32BE(80877103, 4); // SSLRequest
    s.write(ssl);
    const buf = await readSome(s, 800);
    s.destroy();
    ok('PostgreSQL SSLRequest 被拒绝并回 N', buf.toString('utf8') === 'N', buf.toString('utf8'));
  }

  {
    const s = await connect(port);
    s.write(Buffer.from('PING\r\n'));
    const buf = await readSome(s, 800);
    s.destroy();
    ok('Redis PING 返回 +PONG', buf.toString('utf8').startsWith('+PONG'), buf.toString('utf8'));
  }

  {
    const s = await connect(port);
    s.write(mongoHello());
    const buf = await readSome(s, 1500);
    s.destroy();
    ok('Mongo hello 返回 OP_MSG', buf.length >= 16 && buf.readInt32LE(12) === 2013);
    ok('Mongo hello ok:1', buf.includes(Buffer.from('isWritablePrimary')));
  }

  console.log('\n--- 共享同一份 SQL 引擎 ---');
  {
    // 直接用 MT 服务器内部的引擎实例验证：Mongo 与 SQL 走同一个 Database
    const eng = await srv.mysql._getEngine('shared');
    const sameAsPg = (await srv.pg._getEngine('shared')) === eng;
    const sameAsMongo = (await srv.mongo._getEngine('shared')) === eng;
    ok('MySQL/PG/Mongo 取到同一个引擎', sameAsPg && sameAsMongo);
  }

  await new Promise((r) => srv.close(r));

  console.log('\n--- idleProtocol 兜底 ---');
  {
    const redisIdle = createMultiServer({ port: 0, host: '127.0.0.1', idleProtocol: 'redis', noAuth: true });
    await new Promise((r) => redisIdle.listen(r));
    const s = await connect(redisIdle.address.port);
    // 不主动发包：按 idleProtocol 走 Redis，随后发 PING 必须能回
    await new Promise((r) => setTimeout(r, 350));
    s.write(Buffer.from('PING\r\n'));
    const buf = await readSome(s, 800);
    s.destroy();
    ok('idleProtocol=redis 时空闲连接仍可用', buf.toString('utf8').startsWith('+PONG'), buf.toString('utf8'));
    await new Promise((r) => redisIdle.close(r));
  }

  console.log('\n--- CLI serve 入口 ---');
  {
    const bin = path.join(__dirname, '..', 'bin', 'jsql');
    const child = spawn(process.execPath, [bin, 'serve', '-p', '0'], {
      env: { ...process.env, JSQL_NO_STAR_NAG: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { out += c; });
    const started = await new Promise((resolve) => {
      const t = setTimeout(() => resolve(false), 5000);
      const check = () => {
        if (/multi-protocol server on/.test(out) || /serve failed/.test(out)) {
          clearTimeout(t); resolve(/multi-protocol server on/.test(out));
        } else setTimeout(check, 50);
      };
      check();
    });
    ok('jsql serve 默认启动多协议服务器', started, out.trim());
    child.kill('SIGTERM');
    await new Promise((r) => { child.on('exit', r); setTimeout(r, 1000); });
  }

  console.log('\n--- audit7 H5-39 / H5-40 / H5-41 / H7-53 ---');

  // H5-39：MySQL 错误包 message 不得泄漏引擎内部 ER_XXX: 标识符前缀
  {
    const srv = createMysqlServer({ port: 0, host: '127.0.0.1', dataDir: ':memory:', noAuth: true });
    await new Promise(r => srv.listen(r));
    const sock = net.connect(srv.address.port, '127.0.0.1');
    await new Promise((res, rej) => { sock.once('connect', res); sock.once('error', rej); });
    const read = makeMysqlReader(sock);
    await read(); // 握手包
    const caps = 0x0200 | 0x8000 | 0x80000 | 0x01 | 0x2000 | 0x20000 | 0x04;
    const body = Buffer.alloc(32);
    body.writeUInt32LE(caps, 0);
    body.writeUInt32LE(1024 * 1024, 4);
    body[8] = 0x2d;
    const login = Buffer.concat([body, Buffer.from('root\0'), Buffer.from([0]), Buffer.from('mysql_native_password\0')]);
    sock.write(mysqlFrame(login, 1));
    await read();

    const mysqlQuery = async sql => {
      sock.write(mysqlFrame(Buffer.concat([Buffer.from([0x03]), Buffer.from(sql, 'utf8')]), 0));
      const packets = [];
      let p = await read();
      let pl = p.payload;
      packets.push(pl);
      if (pl[0] === 0xff || pl[0] === 0x00) return packets;
      let colCount = pl[0];
      if (colCount === 0xfc) colCount = pl.readUInt16LE(1);
      for (let i = 0; i < colCount; i++) { p = await read(); packets.push(p.payload); }
      if (colCount > 0) { p = await read(); packets.push(p.payload); }
      for (;;) {
        p = await read(); pl = p.payload;
        packets.push(pl);
        if (pl[0] === 0xfe && pl.length < 9) break;
        if (pl[0] === 0xff) break;
      }
      return packets;
    };

    await mysqlQuery('CREATE TABLE t(id INT PRIMARY KEY AUTO_INCREMENT, v VARCHAR(10))');
    await mysqlQuery("INSERT INTO t(v) VALUES('a')");
    const res = await mysqlQuery("INSERT INTO t(id,v) VALUES(1,'x')");
    const errPl = res.find(p => p[0] === 0xff);
    const errMsg = errPl ? errPl.slice(9).toString('utf8') : '';
    const errno = errPl ? errPl.readUInt16LE(1) : 0;
    ok('H5-39 主键冲突回 1062 错误包', Boolean(errPl) && errno === 1062, { errno, errMsg });
    ok('H5-39 message 不含 ER_ 内部前缀', Boolean(errPl) && !/^ER_[A-Z0-9_]+:/.test(errMsg), errMsg);
    ok('H5-39 message 保留面向用户描述', errMsg.includes('Duplicate entry'), errMsg);
    sock.destroy();
    await new Promise(r => srv.close(r));
  }

  // H5-40：Redis 内联命令剥离双/单引号与转义，带空格的值作为一个参数
  {
    const srv = createRedisServer({ port: 0, host: '127.0.0.1', dataDir: ':memory:' });
    await new Promise(r => srv.listen(r));
    const s = await connect(srv.server.address().port);
    s.write(Buffer.from('SET k1 "hello world"\r\n'));
    await readSome(s, 300);
    s.write(Buffer.from("SET k2 'foo bar'\r\n"));
    await readSome(s, 300);
    s.write(redisEncode(['GET', 'k1']));
    let buf = await readSome(s, 500);
    const t1 = buf.toString('utf8');
    ok('H5-40 双引号带空格值解析为一个参数', t1.includes('hello world') && !t1.includes('"hello'), t1);
    s.write(redisEncode(['GET', 'k2']));
    buf = await readSome(s, 500);
    const t2 = buf.toString('utf8');
    ok('H5-40 单引号带空格值解析为一个参数', t2.includes('foo bar') && !t2.includes("'foo"), t2);
    s.destroy();
    srv.stop();
  }

  // H5-41：协议错误帧后断开连接，不再清空缓冲静默丢弃同段后续命令
  {
    const srv = createRedisServer({ port: 0, host: '127.0.0.1', dataDir: ':memory:' });
    await new Promise(r => srv.listen(r));
    const s = await connect(srv.server.address().port);
    let closed = false;
    s.on('close', () => { closed = true; });
    // 同一写入段：畸形 RESP（整数元素充当 bulk）+ 合法 PING
    s.write(Buffer.from('*2\r\n:3\r\n$1\r\nx\r\n*1\r\n$4\r\nPING\r\n'));
    const buf = await readSome(s, 600);
    const text = buf.toString('utf8');
    ok('H5-41 协议错误帧回 -ERR Protocol error', text.startsWith('-ERR Protocol error'), text);
    ok('H5-41 错误后断开连接而非静默保持失步', closed, 'closed=' + closed);
    s.destroy();
    srv.stop();
  }

  // H7-53：Cache 跨类型读命令报 WRONGTYPE；GET 不再泄漏内部 _type 标记
  {
    const c = new Cache();
    c.hset('h', 'f', 'v');
    c.sadd('s', 'm');
    c.rpush('l', 'x');
    const wrongType = (fn) => { try { fn(); return false; } catch (e) { return /^WRONGTYPE/.test(e.message); } };
    ok('H7-53 GET 跨类型报 WRONGTYPE', wrongType(() => c.get('h')));
    ok('H7-53 HGET 跨类型报 WRONGTYPE', wrongType(() => c.hget('l', 'x')));
    ok('H7-53 HKEYS 跨类型报 WRONGTYPE', wrongType(() => c.hkeys('s')));
    ok('H7-53 SMEMBERS 跨类型报 WRONGTYPE', wrongType(() => c.smembers('l')));
    ok('H7-53 LRANGE 跨类型报 WRONGTYPE', wrongType(() => c.lrange('h', 0, -1)));
    ok('H7-53 HLEN 跨类型报 WRONGTYPE', wrongType(() => c.hlen('s')));
    ok('H7-53 SCARD 跨类型报 WRONGTYPE', wrongType(() => c.scard('l')));
    let leakedType = false;
    try { c.get('h'); } catch (e) { leakedType = JSON.stringify(e.message).includes('_type'); }
    ok('H7-53 GET 不再泄漏内部 _type 标记', !leakedType);
    ok('H7-53 同类型读不受影响',
      c.hget('h', 'f') === 'v' && c.smembers('s').join() === 'm' && JSON.stringify(c.lrange('l', 0, -1)) === '["x"]');
    ok('H7-53 缺失键仍回 nil/空集合',
      c.get('missing') === null && c.hkeys('missing').length === 0 && c.smembers('missing').length === 0);
    c.close();
  }

  console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
  if (fail > 0) process.exit(1);
}

main().catch((e) => { console.error(e); process.exit(1); });
