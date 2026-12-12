/* audit9 pr03 回归测试：A9-F#1, A9-G#1, A9-H#1, A9-H#2, A9-H#3（P2 组） */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { spawn } = require('child_process');
const Database = require('../lib/database.js');

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`ok - ${name}`); }
  catch (e) { failed++; console.error(`not ok - ${name}\n  ${(e && e.message) || e}`); }
}

const mkdir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'a9-pr03-'));
const rmdir = (d) => { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* 忽略 */ } };
const waitPort = (port, host, timeoutMs = 5000) => new Promise(resolve => {
  const deadline = Date.now() + timeoutMs;
  const tick = () => {
    const sock = net.connect({ port, host });
    sock.once('connect', () => { sock.destroy(); resolve(true); });
    sock.once('error', () => {
      if (Date.now() > deadline) return resolve(false);
      setTimeout(tick, 150);
    });
  };
  tick();
});

(async () => {
  // ---------- A9-F#1：HTTP client 解析的常驻入口为实际存在的 bin/jsql-server ----------
  await t('audit9 A9-F#1 client 解析到实际常驻入口 jsql-server（子进程可监听）', async () => {
    const entry = path.join(__dirname, '..', 'bin', 'jsql-server');
    assert.ok(fs.existsSync(entry), 'bin/jsql-server 入口应存在');
    const dir = mkdir();
    const cfg = path.join(dir, 'server.json');
    fs.writeFileSync(cfg, JSON.stringify({ port: 43123, host: '127.0.0.1', noAuth: true }));
    const child = spawn(process.execPath, [entry, '--config', cfg], { stdio: 'ignore' });
    try {
      const ready = await waitPort(43123, '127.0.0.1', 5000);
      assert.ok(ready, 'jsql-server 子进程应在端口上监听');
    } finally {
      child.kill('SIGTERM');
      rmdir(dir);
    }
  });

  // ---------- A9-G#1：异步 install 的同步第二次 use() 命中去重，钩子不双触发 ----------
  await t('audit9 A9-G#1 异步安装竞态下重复 use() 只登记一次插件', async () => {
    const db = new Database(':memory:');
    const calls = [];
    const plugin = {
      name: 'race',
      install(engine, ctx) { ctx.on('beforeInsert', (row) => calls.push(row)); return Promise.resolve(); }
    };
    db.use(plugin);
    db.use(plugin); // 同步第二次：finalize 尚未跑，必须凭占位命中去重
    await new Promise(r => setTimeout(r, 50));
    assert.strictEqual(db._plugins.length, 1);
    assert.strictEqual((db._hooks.beforeInsert || []).length, 1);
    await db.createTable('t', { id: { type: 'integer', primaryKey: true } });
    await db.insert('t', { id: 1 });
    assert.strictEqual(calls.length, 1);
    await db.close();
  });

  // ---------- A9-H#1：import() 整表装载走 NOT NULL / 主键唯一 / 唯一 / 范围 / 类型 / CHECK 校验 ----------
  // 整表替换语义：导入行不与表内旧行做合并唯一性校验（旧行先被清空替换）；
  // 但同一载荷内的重复主键/唯一列仍必须拒绝（替换后表状态自洽）。
  await t('audit9 A9-H#1 import() 批内重复主键被拒绝；合法装载通过', async () => {
    const db = new Database(':memory:');
    await db.createTable('t', {
      id: { type: 'integer', primaryKey: true },
      name: { type: 'string', required: true },
      age: { type: 'integer', min: 0, max: 100 },
      email: { type: 'string', unique: true }
    });
    await db.insert('t', { id: 1, name: 'alice', age: 30, email: 'a@x.com' });
    assert.throws(
      () => db.import({ t: [
        { id: 1, name: 'dup-a', age: 30, email: 'a@x.com' },
        { id: 1, name: 'dup-b', age: 31, email: 'b@x.com' }
      ] }),
      /Duplicate entry|ER_DUP_ENTRY|1062/
    );
    // 合法批量装载不应被校验拦截（整表替换语义：装载后只剩导入行）
    db.import({ t: [{ id: 2, name: 'bob', age: 40, email: 'b@x.com' }] });
    const rows = await db.find('t', {});
    assert.strictEqual(rows.length, 1);
    assert.strictEqual(rows[0].name, 'bob');
    await db.close();
  });

  // ---------- A9-H#2：ROLLBACK 快照往返保留 Date / Buffer / BigInt 类型 ----------
  await t('audit9 A9-H#2 事务回滚后 Date / Buffer / BigInt 类型不退化', async () => {
    const db = new Database(':memory:');
    await db.createTable('t', {
      id: { type: 'integer', primaryKey: true, autoIncrement: true },
      j: { type: 'json' }
    });
    await db.insert('t', { j: { d: new Date(0), buf: Buffer.from([5, 6, 7]), big: 9007199254740993n } });
    await db.beginTx();
    await db.insert('t', { j: { note: 'ghost' } });
    await db.rollbackTx();
    const rows = await db.find('t', {});
    assert.strictEqual(rows.length, 1);
    const r = rows[0];
    assert.ok(r.j.d instanceof Date, '嵌套 Date 应还原为 Date');
    assert.ok(Buffer.isBuffer(r.j.buf), '嵌套 Buffer 应还原为 Buffer');
    assert.strictEqual(typeof r.j.big, 'bigint');
    await db.close();
  });

  // ---------- A9-H#3：legacy 单文件 .json 往返保留 Buffer / 嵌套 Date / Buffer / BigInt ----------
  await t('audit9 A9-H#3 单文件 JSON 往返 Buffer / Date / 嵌套类型不退化', async () => {
    const dir = mkdir();
    const file = path.join(dir, 'db.json');
    let db = new Database(file);
    await db.createTable('t', {
      id: { type: 'integer', primaryKey: true, autoIncrement: true },
      bin: { type: 'binary' },
      j: { type: 'json' }
    });
    await db.insert('t', {
      bin: Buffer.from([1, 2, 255, 254]),
      j: { d: new Date(0), buf: Buffer.from([5, 6, 7]), big: 9007199254740993n }
    });
    await db.close();
    db = new Database(file);
    const r = (await db.find('t', {}))[0];
    assert.ok(Buffer.isBuffer(r.bin), 'binary 列 Buffer 应还原');
    assert.ok(r.j.d instanceof Date, 'json 列嵌套 Date 应还原');
    assert.ok(Buffer.isBuffer(r.j.buf), 'json 列嵌套 Buffer 应还原');
    assert.strictEqual(typeof r.j.big, 'bigint');
    await db.close();
    rmdir(dir);
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error('FATAL', e); process.exit(1); });
