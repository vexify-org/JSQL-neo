/* audit17 PR15 回归测试：Redis / PG 5 条 P3 缺陷
   U6-04 jsql redis 未声明旗标（--no-auth）拒绝并退出 1；
   U6-05 INFO 未知 section 回空 bulk，keyspace expires 统计真实 TTL 键数；
   U6-06 CONFIG GET / COMMAND COUNT·DOCS / ROLE 不再 unknown command；
   U6-09 doc/redis.md 版本标注与 package.json 一致；
   U4-11 PG 标量 CAST/表达式列按目标类型通告 OID 并由 pg 解析为 JS 类型。 */
const assert = require('assert');
const fs = require('fs');
const net = require('net');
const path = require('path');
const { spawnSync } = require('child_process');
const ROOT = path.join(__dirname, '..');
const BIN = path.join(ROOT, 'bin', 'jsql');
const { createMultiServer } = require(path.join(ROOT, 'lib', 'multiserver.js'));
const env = Object.assign({}, process.env, { JSQL_NO_STAR_NAG: '1', JSQL_OFFLINE: '1', JSQL_NO_YAGGS: '1' });

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log('ok - ' + name); }
  catch (e) { failed++; console.error('not ok - ' + name + '\n  ' + ((e && e.stack) || e)); }
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
async function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}
async function listenRandom(opts = {}) {
  const port = await freePort();
  const srv = createMultiServer({ ...opts, port, host: '127.0.0.1' });
  await new Promise((res, rej) => srv.listen((e) => (e ? rej(e) : res())));
  return srv;
}
const encResp = (parts) => '*' + parts.length + '\r\n' +
  parts.map(x => '$' + Buffer.byteLength(String(x)) + '\r\n' + x + '\r\n').join('');
function redisCmd(port, parts) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1');
    let buf = '';
    sock.on('data', d => { buf += d.toString('utf8'); });
    sock.once('error', reject);
    sock.once('connect', () => {
      let done = false;
      const finish = () => { if (done) return; done = true; try { sock.destroy(); } catch (_) {} resolve(buf); };
      sock.write(encResp(parts.map(String)));
      // 收到数据后再等一小段，确保整帧到达；无数据时 300ms 兜底
      const poll = setInterval(() => { if (buf.length > 0) { clearInterval(poll); setTimeout(finish, 20); } }, 10);
      setTimeout(() => { clearInterval(poll); finish(); }, 300);
    });
  });
}

(async () => {
  // ---------- U6-04 ----------
  await t('audit17 U6-04 jsql redis 拒绝未声明的 --no-auth（退出 1）', async () => {
    const port = await freePort();
    const r = spawnSync(process.execPath, [BIN, 'redis', '--port', String(port), '--no-auth'], { encoding: 'utf8', env, timeout: 5000 });
    assert.strictEqual(r.status, 1, '应退出 1: ' + r.stdout + r.stderr);
    assert.ok(/Unknown option: --no-auth/.test(r.stdout + r.stderr), '应报 Unknown option: --no-auth: ' + r.stdout + r.stderr);
    assert.ok(!/Redis server on/.test(r.stdout), '不应启动服务');
  });

  // Redis 共用服务
  const rsrv = await listenRandom({ dataDir: ':memory:', noAuth: true });
  try {
    const rport = rsrv.address.port;

    await t('audit17 U6-05 INFO 未知 section 回空 bulk，keyspace expires 统计真实 TTL 键数', async () => {
      const set = await redisCmd(rport, ['SET', 'k1', 'v1', 'EX', '100']);
      assert.ok(/^\+OK/.test(set), 'SET EX 失败: ' + JSON.stringify(set));
      await redisCmd(rport, ['SET', 'k2', 'v2']);
      const ks = await redisCmd(rport, ['INFO', 'keyspace']);
      assert.ok(/db0:keys=2,expires=1/.test(ks), 'keyspace 应统计 2 键 1 过期: ' + JSON.stringify(ks));
      const bogus = await redisCmd(rport, ['INFO', 'bogus']);
      assert.strictEqual(bogus, '$0\r\n\r\n', '未知 section 应回空 bulk: ' + JSON.stringify(bogus));
    });

    await t('audit17 U6-06 CONFIG GET / COMMAND COUNT·DOCS / ROLE 兼容回复', async () => {
      const cfg = await redisCmd(rport, ['CONFIG', 'GET', 'maxmemory']);
      assert.ok(cfg.startsWith('*2\r\n'), 'CONFIG GET 应回数组: ' + JSON.stringify(cfg));
      assert.ok(cfg.includes('$9\r\nmaxmemory\r\n') && cfg.includes('$1\r\n0\r\n'), 'CONFIG GET maxmemory 应为 0: ' + JSON.stringify(cfg));
      const count = await redisCmd(rport, ['COMMAND', 'COUNT']);
      assert.ok(/^:\d+\r\n$/.test(count), 'COMMAND COUNT 应回整数: ' + JSON.stringify(count));
      const docs = await redisCmd(rport, ['COMMAND', 'DOCS']);
      assert.ok(/^\*\d+\r\n/.test(docs) || docs === '*0\r\n', 'COMMAND DOCS 应回数组: ' + JSON.stringify(docs));
      const role = await redisCmd(rport, ['ROLE']);
      assert.ok(role.startsWith('*3\r\n') && role.includes('master'), 'ROLE 应回 master 数组: ' + JSON.stringify(role));
      for (const out of [cfg, count, docs, role]) {
        assert.ok(!/unknown command/.test(out), '不应 unknown command: ' + JSON.stringify(out));
      }
    });
  } finally {
    await new Promise(r => rsrv.close(r));
  }

  // ---------- U6-09 ----------
  await t('audit17 U6-09 doc/redis.md 版本标注与 package.json 一致', async () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    const doc = fs.readFileSync(path.join(ROOT, 'doc', 'redis.md'), 'utf8');
    assert.ok(!/6\.10\.5/.test(doc), 'doc/redis.md 不应残留过期版本 6.10.5');
    assert.ok(doc.includes('**v' + pkg.version + '**'), 'doc/redis.md 应标注当前版本 v' + pkg.version);
  });

  // ---------- U4-11 ----------
  await t('audit17 U4-11 PG 标量 CAST/TRUE 通告 int4/float8/bool OID 并解析为 JS 类型', async () => {
    let pg;
    try { pg = require('pg'); } catch (_) { console.log('  (skip: pg 驱动不在 NODE_PATH)'); return; }
    const srv = await listenRandom({ dataDir: ':memory:', noAuth: true });
    const c = new pg.Client({ host: '127.0.0.1', port: srv.address.port, user: 'root', database: 'default' });
    try {
      await c.connect();
      const r = await c.query('SELECT 1::INT AS i, 1.5::double AS d, TRUE AS b, TRUE');
      assert.strictEqual(r.fields[0].dataTypeID, 23, '1::INT 应为 int4(23)');
      assert.strictEqual(r.fields[1].dataTypeID, 701, '1.5::double 应为 float8(701)');
      assert.strictEqual(r.fields[2].dataTypeID, 16, 'TRUE 应为 bool(16)');
      assert.strictEqual(r.fields[3].dataTypeID, 16, '无别名 TRUE 应为 bool(16)');
      assert.strictEqual(r.rows[0].i, 1);
      assert.strictEqual(r.rows[0].d, 1.5);
      assert.strictEqual(r.rows[0].b, true);
      assert.strictEqual(r.rows[0].true, true);
    } finally {
      await c.end().catch(() => {});
      await new Promise(r => srv.close(r));
    }
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
})();
