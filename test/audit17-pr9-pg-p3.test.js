/* audit17 PR09 回归测试：PostgreSQL 线协议 5 条（P2×1 + P3×4，其中 U4-05 核实为驱动标准行为）
   U4-02 [P2] information_schema.tables 的 TABLE_SCHEMA 按 PG 口径归 public，columns.data_type 用 PG 类型名
              （int4/int8/numeric/text/jsonb/...）；MySQL 方言保持原库名/MySQL 类型名；
   U4-05 [P3] 多语句简单查询：服务端逐条发 RowDescription/DataRow/CommandComplete，
              node-postgres 按标准行为返回结果数组（核实为驱动预期行为，加回归钉住）；
   U4-08 [P3] 同表多个自增列（SERIAL + BIGSERIAL）各自独立回填序列，不再只填一个；
   U4-09 [P3] 未配置任何认证且未开 noAuth 时回 28000（而非 28P01），口令错/未知用户仍 28P01；
   U4-10 [P3] ON CONFLICT DO UPDATE 的 CommandComplete rowCount 按 PG 口径计 1（不再 2）。
   经 pg 真实驱动直连 createPgServer；驱动不在 NODE_PATH 时整组 skip。 */
const path = require('path');
const net = require('net');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
const { createPgServer } = require(path.join(ROOT, 'lib', 'pg_server.js'));

let pg = null;
try { pg = require('pg'); } catch { pg = null; }

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`ok - ${name}`); }
  catch (e) { failed++; console.error(`not ok - ${name}\n  ${(e && e.message) || e}`); }
}

async function freePort() {
  return await new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

async function start(opts = {}) {
  const port = await freePort();
  const srv = createPgServer(Object.assign({ port, host: '127.0.0.1', dataDir: ':memory:' }, opts));
  srv.listen();
  await new Promise((r) => setTimeout(r, 120));
  return { srv, port };
}

(async () => {
  if (!pg) { console.log('skipped: pg 驱动不在 NODE_PATH'); return; }
  const { Client } = pg;

  // ---------- U4-02 / U4-08 / U4-10 ----------
  {
    const { srv, port } = await start({ noAuth: true });
    const c = new Client({ host: '127.0.0.1', port, user: 'u', database: 'app' });
    await c.connect();
    try {
      await t('audit17 U4-02 information_schema.tables 按 table_schema=public 可查，columns.data_type 为 PG 类型名', async () => {
        await c.query('CREATE TABLE is_probe (id INT PRIMARY KEY, label VARCHAR(20), big BIGINT, price NUMERIC(10,2), meta JSONB)');
        const tb = await c.query("SELECT table_schema, table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'is_probe'");
        assert.strictEqual(tb.rows.length, 1, 'table_schema=public 应能查到表: ' + JSON.stringify(tb.rows));
        assert.strictEqual(tb.rows[0].table_schema, 'public');
        const cols = await c.query("SELECT column_name, data_type FROM information_schema.columns WHERE table_name = 'is_probe' ORDER BY ordinal_position");
        const map = Object.fromEntries(cols.rows.map(r => [r.column_name, r.data_type]));
        assert.strictEqual(map.id, 'int4');
        assert.strictEqual(map.label, 'text');
        assert.strictEqual(map.big, 'int8');
        assert.strictEqual(map.price, 'numeric');
        assert.strictEqual(map.meta, 'jsonb');
        const sch = await c.query("SELECT schema_name FROM information_schema.schemata WHERE schema_name = 'public'");
        assert.strictEqual(sch.rows.length, 1, 'schemata 应含 public');
      });

      await t('audit17 U4-08 同一表 SERIAL + BIGSERIAL 两个自增列各自独立回填', async () => {
        await c.query('CREATE TABLE multi_ai (id SERIAL PRIMARY KEY, big BIGSERIAL, label TEXT)');
        await c.query("INSERT INTO multi_ai (label) VALUES ('a')");
        await c.query("INSERT INTO multi_ai (label) VALUES ('b')");
        const r = await c.query('SELECT id, big, label FROM multi_ai ORDER BY id');
        assert.deepStrictEqual(r.rows.map(x => Number(x.id)), [1, 2], 'SERIAL 列应为 1,2: ' + JSON.stringify(r.rows));
        assert.deepStrictEqual(r.rows.map(x => String(x.big)), ['1', '2'], 'BIGSERIAL 列应为 1,2: ' + JSON.stringify(r.rows));
      });

      await t('audit17 U4-10 ON CONFLICT DO UPDATE rowCount 按 PG 口径为 1（插入=1 / DO NOTHING=0）', async () => {
        await c.query("CREATE TABLE oc (email TEXT PRIMARY KEY, meta JSONB)");
        const ins1 = await c.query("INSERT INTO oc (email, meta) VALUES ('a@x', '{\"n\":1}')");
        assert.strictEqual(ins1.command, 'INSERT');
        assert.strictEqual(ins1.rowCount, 1);
        const upd = await c.query("INSERT INTO oc (email, meta) VALUES ('a@x', '{\"n\":2}') ON CONFLICT (email) DO UPDATE SET meta = EXCLUDED.meta");
        assert.strictEqual(upd.command, 'INSERT');
        assert.strictEqual(upd.rowCount, 1, '冲突更新 1 行时 rowCount 应为 1');
        const nil = await c.query("INSERT INTO oc (email, meta) VALUES ('a@x', '{\"n\":3}') ON CONFLICT (email) DO NOTHING");
        assert.strictEqual(nil.rowCount, 0, 'DO NOTHING 跳过时 rowCount 应为 0');
        const rows = await c.query("SELECT meta FROM oc WHERE email = 'a@x'");
        assert.strictEqual(JSON.stringify(rows.rows[0].meta), '{"n":2}');
      });

      await t('audit17 U4-05 多语句简单查询逐条回结果集（node-postgres 返回结果数组）', async () => {
        await c.query("CREATE TABLE mq (id SERIAL PRIMARY KEY, v TEXT)");
        const r = await c.query("INSERT INTO mq (v) VALUES ('one'); INSERT INTO mq (v) VALUES ('two'); SELECT count(*) AS cnt FROM mq");
        assert.ok(Array.isArray(r), 'pg 驱动对多语句应返回结果数组');
        assert.strictEqual(r.length, 3, '应有 3 个结果（2 INSERT + 1 SELECT）');
        assert.strictEqual(r[0].command, 'INSERT');
        assert.strictEqual(r[0].rowCount, 1);
        assert.strictEqual(r[1].command, 'INSERT');
        assert.strictEqual(r[2].command, 'SELECT');
        assert.strictEqual(String(r[2].rows[0].cnt), '2');
        const after = await c.query('SELECT count(*) AS cnt FROM mq');
        assert.strictEqual(String(after.rows[0].cnt), '2');
      });
    } finally {
      try { await c.end(); } catch { /* 忽略 */ }
      await new Promise((res) => srv.close(res));
    }
  }

  // ---------- U4-09：未配置认证 → 28000；口令错 → 28P01 ----------
  await t('audit17 U4-09 未配置认证且未开 noAuth 回 28000；错误口令回 28P01', async () => {
    const { srv, port } = await start({});
    try {
      let code = null, msg = '';
      try {
        const c = new Client({ host: '127.0.0.1', port, user: 'postgres', database: 'app' });
        await c.connect();
        await c.end();
      } catch (e) { code = e.code; msg = e.message; }
      assert.strictEqual(code, '28000', '未配置认证应回 28000，实际 ' + code + ' ' + msg);
      assert.ok(!/password authentication failed/.test(msg), '不应伪装成口令错误: ' + msg);
    } finally {
      await new Promise((res) => srv.close(res));
    }
    const second = await start({ auth: { admin: { password: 'secret', databases: ['*'] } } });
    try {
      let code = null;
      try {
        const c = new Client({ host: '127.0.0.1', port: second.port, user: 'admin', password: 'wrong', database: 'app' });
        await c.connect();
        await c.end();
      } catch (e) { code = e.code; }
      assert.strictEqual(code, '28P01', '口令错误应回 28P01，实际 ' + code);
    } finally {
      await new Promise((res) => second.srv.close(res));
    }
  });

  console.log(`\n${failed === 0 ? 'ALL PASS' : 'FAILURES'} — ${passed} passed, ${failed} failed\n`);
  if (failed > 0) process.exit(1);
})().catch((e) => { console.error(e && e.stack || e); process.exit(1); });