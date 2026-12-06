// audit9 pr10 回归测试：A9-G#4, A9-G#5, A9-G#6, A9-G#7, A9-G#8
// Redis 守卫 / Cache 写守卫 / 微秒精度 / 模块引擎反向摘除组 —— 全部经公共 API 或真实 socket 断言外部可观测行为。
const assert = require('assert');
const net = require('net');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Database, Cache } = require('../index.js');
const { createRedisServer } = require('../lib/redis_server.js');
const { ModuleManager } = require('../lib/mod.js');

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`ok - ${name}`); }
  catch (e) { failed++; console.error(`not ok - ${name}\n  ${e && e.message}`); }
}

/* ---------- Redis RESP / inline 客户端 ---------- */
function redisFrame(args) {
  const parts = args.map((a) => {
    const b = Buffer.from(String(a));
    return '$' + b.length + '\r\n' + b + '\r\n';
  });
  return Buffer.from('*' + args.length + '\r\n' + parts.join(''));
}
function redisCall(srv, args) {
  return new Promise((resolve) => {
    const port = srv.server.address().port;
    const sock = net.connect(port, '127.0.0.1');
    const chunks = [];
    let timer;
    const done = () => { clearTimeout(timer); resolve(Buffer.concat(chunks).toString('utf8').trim()); sock.end(); };
    sock.on('connect', () => sock.write(redisFrame(args)));
    sock.on('data', (c) => { chunks.push(c); clearTimeout(timer); timer = setTimeout(done, 30); });
    sock.on('error', () => { clearTimeout(timer); resolve(''); });
  });
}
function redisInline(srv, line) {
  return new Promise((resolve) => {
    const port = srv.server.address().port;
    const sock = net.connect(port, '127.0.0.1');
    const chunks = [];
    let timer;
    const done = () => { clearTimeout(timer); resolve(Buffer.concat(chunks).toString('utf8').trim()); sock.end(); };
    sock.on('connect', () => sock.write(line + '\r\n'));
    sock.on('data', (c) => { chunks.push(c); clearTimeout(timer); timer = setTimeout(done, 30); });
    sock.on('error', () => { clearTimeout(timer); resolve(''); });
  });
}

(async () => {
// ---------- A9-G#4：内联命令空引号实参不得被分词器丢弃 ----------
await t('audit9 A9-G#4 inline SET k "" 写入空串回 +OK，GET 回 $0', async () => {
  const srv = createRedisServer({ port: 0, host: '127.0.0.1', dataDir: ':memory:' });
  await new Promise((r) => srv.listen(r));
  try {
    const setReply = await redisInline(srv, 'SET k2 ""');
    assert.strictEqual(setReply, '+OK', '空引号值必须与 RESP bulk $0 等价写入，实际: ' + setReply);
    const getReply = await redisCall(srv, ['GET', 'k2']);
    assert.strictEqual(getReply, '$0', '空串 GET 应回 bulk 空串 $0，实际: ' + getReply);
  } finally {
    srv.server.close();
  }
});

// ---------- A9-G#5：SET / MSET 覆盖 hash/list/Set 键必须报 WRONGTYPE ----------
await t('audit9 A9-G#5 SET 覆写 hash/list/Set 回 WRONGTYPE，原集合结构保留', async () => {
  const srv = createRedisServer({ port: 0, host: '127.0.0.1', dataDir: ':memory:' });
  await new Promise((r) => srv.listen(r));
  try {
    await redisCall(srv, ['HSET', 'h', 'f', 'v']);
    await redisCall(srv, ['RPUSH', 'l', 'a']);
    await redisCall(srv, ['SADD', 's', 'x']);

    const setHash = await redisCall(srv, ['SET', 'h', 'scalar']);
    assert.ok(setHash.startsWith('-WRONGTYPE'), 'SET hash 键应回 WRONGTYPE，实际: ' + setHash);
    const setList = await redisCall(srv, ['SET', 'l', 'scalar']);
    assert.ok(setList.startsWith('-WRONGTYPE'), 'SET list 键应回 WRONGTYPE，实际: ' + setList);
    const setSet = await redisCall(srv, ['SET', 's', 'scalar']);
    assert.ok(setSet.startsWith('-WRONGTYPE'), 'SET Set 键应回 WRONGTYPE，实际: ' + setSet);

    // MSET 同路守卫：任一槽位命中非 string 键整条命令拒绝
    const msetSet = await redisCall(srv, ['MSET', 's', 'scalar']);
    assert.ok(msetSet.startsWith('-WRONGTYPE'), 'MSET 覆写 Set 键应回 WRONGTYPE，实际: ' + msetSet);

    // 原集合数据未被抹掉
    const typeHash = await redisCall(srv, ['TYPE', 'h']);
    assert.strictEqual(typeHash, '+hash', 'hash 键类型必须保留');
    const hgetall = await redisCall(srv, ['HGETALL', 'h']);
    assert.ok(hgetall.includes('f') && hgetall.includes('v'), 'hash 字段保留: ' + hgetall);
    const llen = await redisCall(srv, ['LLEN', 'l']);
    assert.strictEqual(llen, ':1', 'list 元素保留');
  } finally {
    srv.server.close();
  }
});

// ---------- A9-G#6：Cache set() 覆盖非 string 集合键抛 WRONGTYPE ----------
await t('audit9 A9-G#6 Cache set() 覆写 hash/list/set 抛 WRONGTYPE，结构不被改写', async () => {
  const c = new Cache();
  c.hset('h', 'f', 'v');
  c.rpush('l', 'x');
  c.sadd('s', 'm');

  let hashErr = null;
  try { c.set('h', 'scalar'); } catch (e) { hashErr = e; }
  assert(hashErr && /^WRONGTYPE/.test(hashErr.message), 'set() 覆写 hash 必须抛 WRONGTYPE');
  let listErr = null;
  try { c.set('l', 'scalar'); } catch (e) { listErr = e; }
  assert(listErr && /^WRONGTYPE/.test(listErr.message), 'set() 覆写 list 必须抛 WRONGTYPE');
  let setErr = null;
  try { c.set('s', 'scalar'); } catch (e) { setErr = e; }
  assert(setErr && /^WRONGTYPE/.test(setErr.message), 'set() 覆写 set 必须抛 WRONGTYPE');

  assert.strictEqual(c.type('h'), 'hash', 'hash 类型保留');
  assert.strictEqual(c.type('l'), 'list', 'list 类型保留');
  assert.strictEqual(c.type('s'), 'set', 'set 类型保留');
  assert.strictEqual(c.hget('h', 'f'), 'v', 'hash 字段保留');

  // 正向对照：string 键之间覆盖不受守卫影响
  c.set('plain', 'a');
  c.set('plain', 'b');
  assert.strictEqual(c.get('plain'), 'b');
});

// ---------- A9-G#7：DATE_ADD/SUB MICROSECOND 保留亚毫秒精度 ----------
await t('audit9 A9-G#7 MICROSECOND 加减保留微秒分量（.5005 / .4995）', async () => {
  const db = new Database(':memory:');
  try {
    const add = await db.query("SELECT DATE_ADD('2020-01-01 00:00:00.5', INTERVAL 500 MICROSECOND) AS r");
    assert.strictEqual(add.rows[0][0], '2020-01-01 00:00:00.5005', 'ADD 500μs 应保留亚毫秒: ' + JSON.stringify(add.rows));
    const sub = await db.query("SELECT DATE_SUB('2020-01-01 00:00:00.5', INTERVAL 500 MICROSECOND) AS r");
    assert.strictEqual(sub.rows[0][0], '2020-01-01 00:00:00.4995', 'SUB 500μs 应保留亚毫秒: ' + JSON.stringify(sub.rows));
    // 整秒级微秒增量仍回整秒格式（既有 H9-65 口径不回归）
    const whole = await db.query("SELECT DATE_ADD('2026-01-31 00:00:00', INTERVAL 1000000 MICROSECOND) AS r");
    assert.strictEqual(whole.rows[0][0], '2026-01-31 00:00:01', '1000000μs = 1 秒，不应附加小数秒: ' + JSON.stringify(whole.rows));
  } finally {
    await db.close();
  }
});

// ---------- A9-G#8：引擎 close() 后从 _appliedEngines 反向摘除 ----------
await t('audit9 A9-G#8 db.close() 后 _appliedEngines 不再持有已关闭引擎', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mod-a9pr10-'));
  const cfg = path.join(tmp, 'mods.json');
  const mm = new ModuleManager(cfg);
  const db = new Database(':memory:');
  mm.applyTo(db);
  assert.strictEqual(mm._appliedEngines.size, 1, 'applyTo 后应登记该引擎');
  assert(mm._appliedEngines.has(db));
  await db.close();
  assert.strictEqual(mm._appliedEngines.size, 0, 'close() 后跟踪集合必须清空');
  assert(!mm._appliedEngines.has(db), '不得残留已关闭引擎引用');
  fs.rmSync(tmp, { recursive: true, force: true });
});

console.log(`${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
})();
