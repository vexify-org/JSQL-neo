/*
 * audit13 PR03 回归测试：B/01、B/02、E/01、D/04、C/02
 *   node test/audit13-pr03.test.js
 *
 * 覆盖：
 *   B/01 对象 API 绑定层识别 `$not`（顶层与字段级）：WASM / NATIVE 与纯 JS
 *        同一用例取反结果一致，不再静默空集。
 *   B/02 WASM 自增主键：SQL `INSERT ... RETURNING id` 回填生成键，对象 API
 *        insert 回传分配到的 id，不再返回 null。
 *   E/01 Mongo update / replaceOne 撞唯一索引回 BSON 11000，不再被 catch 归码成 9。
 *   D/04 列声明 COLLATE utf8mb4_bin 贯穿 LIKE / IN / JOIN ON，按字节敏感匹配。
 *   C/02 迁移 up() 中途失败时回滚本次对既有表加的列/索引，重跑 migrate 不再撞
 *        1060 duplicate column，现场可自愈重试。
 *
 * E/01 需要 mongodb 驱动；驱动不在 NODE_PATH 时该用例 skip（不计失败），其余
 * 用例直连内置引擎始终执行。
 */
const path = require('path');
const net = require('net');
const assert = require('assert');
const ROOT = path.join(__dirname, '..');
const { Database, executeSQL, createMultiServer } = require(path.join(ROOT, 'index.js'));
const { JSQL: WasmJSQL } = require(path.join(ROOT, 'lib', 'wasm_client'));
const { JSQL: NativeJSQL } = require(path.join(ROOT, 'lib', 'native_client'));

let mongo = null;
let mongoAvailable = true;
try {
  mongo = require('mongodb');
} catch (e) {
  mongoAvailable = false;
}

let passed = 0;
let failed = 0;

async function t(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`ok - ${name}`);
  } catch (e) {
    failed++;
    console.error(`not ok - ${name}\n  ${(e && e.message) || e}`);
  }
}

// ── 三实例工厂：纯 JS / WASM / NATIVE，绑定层用例同用例各跑一遍 ──────────────
const engines = [
  {
    label: 'JS',
    async start() { return new Database(':memory:', { modules: false }); },
    async stop(db) { await db.stop && db.stop(); },
  },
  {
    label: 'WASM',
    async start() { const db = new WasmJSQL({ modules: false }); await db.start(); return db; },
    async stop(db) { await db.stop && db.stop(); },
  },
  {
    label: 'NATIVE',
    async start() { const db = new NativeJSQL({ modules: false }); await db.start(); return db; },
    async stop(db) { await db.stop && db.stop(); },
  },
];

const SAMPLE_ROWS = [
  { id: 1, name: 'a', age: 30, city: 'x' },
  { id: 2, name: 'b', age: 17, city: 'y' },
  { id: 3, name: 'c', age: 30, city: 'x' },
  { id: 4, name: 'd', age: 42, city: 'z' },
];

async function freePort() {
  for (let i = 0; i < 12; i++) {
    const port = 45000 + Math.floor(Math.random() * 2000);
    const probe = net.createServer();
    const ok = await new Promise((res) => {
      probe.once('error', () => res(false));
      probe.once('listening', () => res(true));
      probe.listen(port, '127.0.0.1');
    });
    await new Promise((res) => probe.close(res));
    if (ok) return port;
  }
  throw new Error('no free port in 45000-46999');
}

(async () => {
  // ---------- B/01：$not 顶层 + 字段级，三引擎结果对齐 ----------------------
  for (const eng of engines) {
    await t(`audit13 B/01 [${eng.label}] $not 顶层与字段级取反返回正确行`, async () => {
      const db = await eng.start();
      try {
        await db.createTable('t', {
          id: { type: 'integer', primaryKey: true },
          name: { type: 'string' }, age: { type: 'integer' }, city: { type: 'string' },
        });
        await db.insert('t', SAMPLE_ROWS);
        const top = (await db.find('t', { $not: { age: 17 } })).map(r => r.id);
        const field = (await db.find('t', { age: { $not: { $eq: 17 } } })).map(r => r.id);
        assert.deepStrictEqual(top, [1, 3, 4], `顶层 $not 结果不符: ${JSON.stringify(top)}`);
        assert.deepStrictEqual(field, [1, 3, 4], `字段级 $not 结果不符: ${JSON.stringify(field)}`);
      } finally {
        await eng.stop(db);
      }
    });
  }

  // ---------- B/02：自增主键 RETURNING 回填 + 对象 insert 回传 id -----------
  for (const eng of engines) {
    await t(`audit13 B/02 [${eng.label}] 自增主键 RETURNING 回填且 insert 回传真实 id`, async () => {
      const db = await eng.start();
      try {
        await db.createTable('t', {
          id: { type: 'integer', primaryKey: true, autoIncrement: true },
          name: { type: 'string' },
        });
        const r1 = await db.query("INSERT INTO t (name) VALUES ('auto') RETURNING id, name");
        const ret = r1.rows || r1;
        assert.ok(Array.isArray(ret) && ret.length === 1, 'RETURNING 应返回一行');
        assert.strictEqual(ret[0][0], 1, `RETURNING 自增 id 应为 1，实得 ${JSON.stringify(ret)}`);
        const ids = await db.insert('t', { name: 'via-obj' });
        assert.ok(Array.isArray(ids) && ids.length === 1, '对象 insert 应回传 id 数组');
        assert.strictEqual(ids[0], 2, `对象 insert 回传 id 应为 2，实得 ${JSON.stringify(ids)}`);
      } finally {
        await eng.stop(db);
      }
    });
  }

  // ---------- D/04：bin 列 COLLATE 贯穿 LIKE / IN / JOIN ON ----------------
  await t('audit13 D/04 bin 列 LIKE / IN / JOIN ON 按字节敏感匹配', async () => {
    const db = new Database(':memory:');
    try {
      await executeSQL(db, 'CREATE TABLE bin_t (id INT, name VARCHAR(20) COLLATE utf8mb4_bin)');
      await executeSQL(db, "INSERT INTO bin_t VALUES (1,'Apple'),(2,'apple')");

      const eq = (await executeSQL(db, "SELECT id,name FROM bin_t WHERE name='apple'")).rows;
      assert.deepStrictEqual(eq, [[2, 'apple']], 'bin 等值只命中精确小写行');

      const like = (await executeSQL(db, "SELECT id,name FROM bin_t WHERE name LIKE 'A%'")).rows;
      assert.deepStrictEqual(like, [[1, 'Apple']], 'bin LIKE 不应折叠大小写');

      const inList = (await executeSQL(db, "SELECT id,name FROM bin_t WHERE name IN ('APPLE','apple')")).rows;
      assert.deepStrictEqual(inList, [[2, 'apple']], 'bin IN 不应折叠大小写');

      await executeSQL(db, 'CREATE TABLE jb (k VARCHAR(20) COLLATE utf8mb4_bin, v INT)');
      await executeSQL(db, "INSERT INTO jb VALUES ('Alice',1)");
      await executeSQL(db, 'CREATE TABLE jc (k VARCHAR(20), v INT)');
      await executeSQL(db, "INSERT INTO jc VALUES ('alice',2)");

      const join = (await executeSQL(db, 'SELECT jb.v, jc.v FROM jb JOIN jc ON jb.k=jc.k')).rows;
      assert.deepStrictEqual(join, [], 'JOIN ON 两侧大小写不同不应匹配');

      const eqBin = (await executeSQL(db, "SELECT v FROM jb WHERE k='alice'")).rows;
      assert.deepStrictEqual(eqBin, [], 'bin 等值不应命中大小写变体');
    } finally {
      await db.stop && db.stop();
    }
  });

  // ---------- C/02：迁移列级 DDL 失败回滚，重跑可自愈 ----------------------
  await t('audit13 C/02 迁移中途失败回滚已加列，重跑不再撞 1060 duplicate column', async () => {
    const db = new Database(':memory:');
    try {
      await executeSQL(db, 'CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT)');
      await db.insert('users', { id: 1, name: '旧行' });

      db.addMigration({ version: 1, name: 'init', up: async () => {}, down: async () => {} });
      db.addMigration({
        version: 2,
        name: 'add_email_then_boom',
        up: async (d) => {
          await d.query('ALTER TABLE users ADD COLUMN email TEXT', { allowWrites: true });
          await d.query('ALTER TABLE users ADD COLUMN phone TEXT', { allowWrites: true });
          throw new Error('migration boom after column adds');
        },
        down: async () => {},
      });

      let firstErr = null;
      try { await db.migrate(); } catch (e) { firstErr = e; }
      assert.ok(firstErr, '首次迁移必须抛错');
      assert.strictEqual(db._getCurrentVersion(), 1, '失败后版本号不前进');
      assert.deepStrictEqual(
        Object.keys(db._tables.users._schema), ['id', 'name'],
        '失败后已加列应被补偿回滚');

      let rerunErr = null;
      try { await db.migrate(); } catch (e) { rerunErr = e; }
      assert.ok(rerunErr, '重跑仍会在同一处主动抛错');
      assert.notStrictEqual(rerunErr.code, 1060, '重跑不应再撞 1060 duplicate column');
      assert.deepStrictEqual(
        Object.keys(db._tables.users._schema), ['id', 'name'],
        '重跑失败后列级残留已清理');
    } finally {
      await db.close();
    }
  });

  // ---------- E/01：Mongo update 唯一冲突回 11000（需驱动） ----------------
  if (!mongoAvailable) {
    console.log('skipped: mongodb 驱动不在 NODE_PATH，E/01 用例跳过');
  } else {
    await t('audit13 E/01 Mongo update 撞唯一索引回 11000，不归码成 9', async () => {
      const port = await freePort();
      const srv = createMultiServer({ port, host: '127.0.0.1', dataDir: ':memory:', noAuth: true });
      await new Promise((res, rej) => srv.listen((e) => (e ? rej(e) : res())));
      let mc = null;
      try {
        mc = new mongo.MongoClient(`mongodb://127.0.0.1:${port}/?directConnection=true`,
          { serverSelectionTimeoutMS: 3000 });
        await mc.connect();
        const col = mc.db('f1').collection('p');
        await col.createIndex({ sku: 1 }, { unique: true, name: 'sku_1' });
        await col.insertOne({ _id: 1, sku: 'S1' });
        await col.insertOne({ _id: 2, sku: 'S2' });

        let insertDup = null;
        try { await col.insertOne({ _id: 3, sku: 'S1' }); } catch (e) { insertDup = e; }
        assert.ok(insertDup, 'insert 重复键必须报错');
        assert.strictEqual(insertDup.code, 11000, `insert 重复键码应为 11000，实得 ${insertDup.code}`);

        let updateDup = null;
        try { await col.updateOne({ _id: 2 }, { $set: { sku: 'S1' } }); } catch (e) { updateDup = e; }
        assert.ok(updateDup, 'update 重复键必须报错');
        assert.strictEqual(updateDup.code, 11000, `update 重复键码应为 11000，实得 ${updateDup.code}`);
      } finally {
        if (mc) await mc.close();
        await new Promise((res) => srv.close(() => res()));
      }
    });
  }

  console.log(`${passed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
})().catch((e) => { console.error(e); process.exit(1); });
