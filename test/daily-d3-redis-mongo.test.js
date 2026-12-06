/*
 * T3 剧本4「Node 官方驱动日常」回归测试：
 *   1. Redis MULTI/EXEC 事务（含 QUEUED 入队、EXEC 批量回复、无 MULTI 报错）
 *   2. Redis SCAN 键遍历（[cursor, [keys]] 形状 + MATCH 过滤）
 *   3. MongoDB 聚合 $project 字段引用重命名（{ age: '$_id' } 输出 age 列）
 *
 * 不依赖外部 ioredis / mongodb 驱动：Redis 走原生 net + 手写最小 RESP2 编解码；
 * Mongo 走库内 createMongoServer()._dispatch 直调。
 *   node test/daily-d3-redis-mongo.test.js
 */
const assert = require('assert');
const net = require('net');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const { createRedisServer, createMongoServer } = require(path.join(ROOT, 'index.js'));

let passed = 0, failed = 0;
function ok(name, cond, extra) {
  if (cond) { passed++; console.log('[OK]', name); }
  else { failed++; console.log('[FAIL]', name, extra !== undefined ? '→ ' + JSON.stringify(extra) : ''); }
}

/* ---------- 最小 RESP2 编解码（单连接复用，匹配 MULTI/EXEC 会话语义） ---------- */

function respFrame(args) {
  const parts = [Buffer.from(`*${args.length}\r\n`)];
  for (const a of args) {
    const s = Buffer.from(String(a), 'utf8');
    parts.push(Buffer.from(`$${s.length}\r\n`), s, Buffer.from('\r\n'));
  }
  return Buffer.concat(parts);
}

function tryParseResp(buf) {
  if (!buf.length) return null;
  const t = buf[0];
  const cr = buf.indexOf('\r\n');
  if (cr < 0) return null;
  if (t === 0x2d) return { value: { __err: buf.slice(1, cr).toString() }, rest: cr + 2 };
  if (t === 0x2b) return { value: buf.slice(1, cr).toString(), rest: cr + 2 };
  if (t === 0x3a) return { value: Number(buf.slice(1, cr).toString()), rest: cr + 2 };
  if (t === 0x24) {
    const len = Number(buf.slice(1, cr).toString());
    if (len === -1) return { value: null, rest: cr + 2 };
    const start = cr + 2;
    if (buf.length < start + len + 2) return null;
    return { value: buf.slice(start, start + len).toString(), rest: start + len + 2 };
  }
  if (t === 0x2a) {
    const n = Number(buf.slice(1, cr).toString());
    let rest = cr + 2;
    const arr = [];
    for (let i = 0; i < n; i++) {
      const p = tryParseResp(buf.slice(rest));
      if (!p) return null;
      arr.push(p.value);
      rest += p.rest;
    }
    return { value: arr, rest };
  }
  throw new Error('unknown RESP type ' + t);
}

class RedisSession {
  constructor(sock) {
    this.sock = sock;
    this.buf = Buffer.alloc(0);
    this.waiters = [];
    sock.on('data', (c) => { this.buf = Buffer.concat([this.buf, c]); this.drain(); });
  }
  drain() {
    while (this.waiters.length) {
      const r = tryParseResp(this.buf);
      if (!r) break;
      this.buf = this.buf.slice(r.rest);
      this.waiters.shift()(r.value);
    }
  }
  cmd(...args) {
    return new Promise((resolve) => {
      this.waiters.push(resolve);
      this.sock.write(respFrame(args));
      this.drain();
    });
  }
  end() { this.sock.end(); }
}

async function withRedisSession(fn) {
  const srv = createRedisServer({ port: 0, dataDir: ':memory:' });
  await new Promise((r) => srv.listen(r));
  const sock = net.connect(srv.server.address().port, '127.0.0.1');
  await new Promise((r) => sock.on('connect', r));
  const session = new RedisSession(sock);
  try { await fn(srv, session); }
  finally { session.end(); srv.stop(); }
}

/* ---------- 用例 1：Redis MULTI/EXEC 事务 ---------- */

async function testMultiExec() {
  await withRedisSession(async (srv, session) => {
    // 事务外先放一个种子键
    await session.cmd('SET', 'seed', '0');

    const multi = await session.cmd('MULTI');
    ok('MULTI 返回 OK', multi === 'OK', multi);

    const q1 = await session.cmd('SET', 'm1', '1');
    const q2 = await session.cmd('INCR', 'm1');
    const q3 = await session.cmd('GET', 'm1');
    ok('入队命令逐条返回 QUEUED', q1 === 'QUEUED' && q2 === 'QUEUED' && q3 === 'QUEUED', [q1, q2, q3]);

    const exec = await session.cmd('EXEC');
    ok('EXEC 返回批量回复数组', Array.isArray(exec), exec);
    ok('EXEC: SET → OK', exec && exec[0] === 'OK', exec);
    ok('EXEC: INCR → 2（事务内累加生效）', exec && exec[1] === 2, exec);
    ok('EXEC: GET → "2"', exec && exec[2] === '2', exec);

    // 无事务上下文的 EXEC / DISCARD 必须报明确错误，而不是 unknown command
    const execErr = await session.cmd('EXEC');
    ok('EXEC without MULTI 报错', execErr && execErr.__err === 'ERR EXEC without MULTI', execErr);
    const discardErr = await session.cmd('DISCARD');
    ok('DISCARD without MULTI 报错', discardErr && discardErr.__err === 'ERR DISCARD without MULTI', discardErr);

    // DISCARD 清队列后不执行任何入队命令
    await session.cmd('MULTI');
    await session.cmd('SET', 'discard-me', 'x');
    const discard = await session.cmd('DISCARD');
    ok('DISCARD 清空队列返回 OK', discard === 'OK', discard);
    ok('DISCARD 后入队键未落库', (await session.cmd('GET', 'discard-me')) === null);
  });
}

/* ---------- 用例 2：Redis SCAN 键遍历 ---------- */

async function testScan() {
  await withRedisSession(async (srv, session) => {
    await session.cmd('SET', 'scan:1', '1');
    await session.cmd('SET', 'scan:2', '2');
    await session.cmd('SET', 'other', '9');

    const res = await session.cmd('SCAN', '0', 'MATCH', 'scan:*', 'COUNT', '10');
    ok('SCAN 回复形状为 [cursor, [keys]]', Array.isArray(res) && Array.isArray(res[1]), res);
    ok('SCAN 游标回到 0', res && res[0] === '0', res && res[0]);
    const keys = (res && res[1]) || [];
    ok('SCAN MATCH 命中 scan:1 / scan:2', keys.includes('scan:1') && keys.includes('scan:2'), keys);
    ok('SCAN MATCH 排除 other', !keys.includes('other'), keys);

    const all = await session.cmd('SCAN', '0');
    const allKeys = (all && all[1]) || [];
    ok('SCAN 0 不带 MATCH 返回全部键',
      allKeys.includes('scan:1') && allKeys.includes('scan:2') && allKeys.includes('other'), allKeys);
  });
}

/* ---------- 用例 3：MongoDB $project 字段引用重命名 ---------- */

async function testMongoProjectRename() {
  const srv = createMongoServer({ port: 0, noAuth: true, dataDir: ':memory:' });
  await new Promise((r) => srv.listen(r));
  try {
    const engine = await srv._getEngine('test');
    await engine.createTable('users', {
      _id: { type: 'integer' },
      name: { type: 'string' },
      age: { type: 'integer' },
      score: { type: 'number' },
    });
    const table = engine._ensureTable('users');
    table._rows = [
      { _id: 1, name: 'alice', age: 31, score: 9.5 },
      { _id: 2, name: 'bob', age: 25, score: 8.0 },
      { _id: 3, name: 'carol', age: 30, score: 7.5 },
    ];

    const r = await srv._dispatch('aggregate', {
      aggregate: 'users',
      pipeline: [
        { $match: { age: { $gte: 30 } } },
        { $group: { _id: '$age', n: { $sum: 1 }, avg: { $avg: '$score' } } },
        { $sort: { _id: 1 } },
        { $project: { _id: 0, age: '$_id', n: 1, avg: 1 } },
      ],
      '$db': 'test',
    });
    const rows = r.cursor ? r.cursor.firstBatch : [];
    ok('aggregate 返回 2 个分组', rows.length === 2, rows);
    ok('每行含重命名列 age', rows.every((row) => row.age !== undefined), rows);
    ok('age 取值来自分组键 $_id',
      rows.map((x) => x.age).sort((a, b) => a - b).join(',') === '30,31', rows);
    ok('$project _id:0 不输出 _id', rows.every((row) => row._id === undefined), rows);
    ok('保留 n / avg 派生字段', rows.every((row) => typeof row.n === 'number' && typeof row.avg === 'number'), rows);
  } finally {
    srv.close();
  }
}

(async () => {
  await testMultiExec();
  await testScan();
  await testMongoProjectRename();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
})().catch((e) => { console.error('FATAL', e); process.exit(1); });
