/* audit9 pr01 回归测试：A9-A#1, A9-A#2, A9-B#2, A9-B#4, A9-C#8（P2 组） */
const assert = require('assert');
const h = require('./issue-mysql-harness.js');
const { JSQL } = require('../index.js');
const { createMongoServer } = require('../lib/mongo_server.js');

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`ok - ${name}`); }
  catch (e) { failed++; console.error(`not ok - ${name}\n  ${(e && e.message) || e}`); }
}

(async () => {
  // ---------- A9-A#1：DATE_ADD/DATE_SUB 的 INTERVAL 数量为列引用时按行取值 ----------
  await t('audit9 A9-A#1 INTERVAL 数量取列值（DATE_ADD/DATE_SUB）', async () => {
    const db = new JSQL({ mode: 'memory' });
    await db.start();
    try {
      await db.query('CREATE TABLE t (v INT)');
      await db.query('INSERT INTO t VALUES (10),(20)');
      const add = await db.query("SELECT v, DATE_ADD('2020-01-01', INTERVAL v DAY) AS d FROM t");
      assert.deepStrictEqual(add.rows, [[10, '2020-01-11'], [20, '2020-01-21']]);
      const sub = await db.query("SELECT v, DATE_SUB('2020-01-21', INTERVAL v DAY) AS d FROM t");
      assert.deepStrictEqual(sub.rows, [[10, '2020-01-11'], [20, '2020-01-01']]);
    } finally { await db.stop(); }
  });

  // ---------- A9-A#2：非法日历日（2020-02-30）部件函数返回 NULL ----------
  await t('audit9 A9-A#2 非法日历日部件函数返回 NULL（DAY/MONTH/QUARTER/LAST_DAY/MONTHNAME）', async () => {
    const db = new JSQL({ mode: 'memory' });
    await db.start();
    try {
      const bad = await db.query(
        "SELECT DAY('2020-02-30'), MONTH('2020-02-30'), QUARTER('2020-02-30')," +
        " LAST_DAY('2020-02-30'), MONTHNAME('2020-02-30')");
      assert.deepStrictEqual(bad.rows, [[null, null, null, null, null]]);
      const ok = await db.query("SELECT DAY('2020-02-29'), LAST_DAY('2020-02-29'), MONTHNAME('2020-02-29')");
      assert.deepStrictEqual(ok.rows, [[29, '2020-02-29', 'February']]);
    } finally { await db.stop(); }
  });

  // ---------- A9-B#2：COM_INIT_DB 剥离库名末尾 NUL 终止符 ----------
  await t('audit9 A9-B#2 COM_INIT_DB NUL 结尾库名切库成功', async () => {
    const srv = await h.startServer({ dataDir: ':memory:', noAuth: true });
    const c = await h.rawConnect(srv._server.address().port);
    try {
      await h.query(c.read, c.sock, 'CREATE DATABASE alpha');
      // 标准 NUL 终止串负载：alpha\0
      const body = Buffer.concat([Buffer.from([0x02]), Buffer.from('alpha\0', 'utf8')]);
      c.sock.write(h.frame(body, 0));
      const p = await c.read();
      const pl = p.payload || p.raw;
      assert.notStrictEqual(pl[0], 0xff, `NUL 结尾库名不应报错: ${pl.slice(9).toString('utf8')}`);
    } finally {
      c.sock.destroy();
      await new Promise(r => srv.close(r));
    }
  });

  // ---------- A9-B#4：COM_CHANGE_USER 释放预处理句柄，旧 stmtId 再 EXECUTE 报 1243 ----------
  await t('audit9 A9-B#4 COM_CHANGE_USER 后旧预处理句柄不可用（1243）', async () => {
    const srv = await h.startServer({ dataDir: ':memory:', noAuth: true });
    const c = await h.rawConnect(srv._server.address().port);
    try {
      await h.query(c.read, c.sock, 'CREATE TABLE t(a INT)');
      await h.query(c.read, c.sock, 'INSERT INTO t VALUES(11)');
      const st = await h.prepare(c.read, c.sock, 'SELECT a FROM t');

      // COM_CHANGE_USER(0x11)：root\0 + auth 长度 lenenc(0)
      const chgBody = Buffer.concat([Buffer.from('root', 'utf8'), Buffer.from([0]), Buffer.from([0])]);
      c.sock.write(h.frame(Buffer.concat([Buffer.from([0x11]), chgBody]), 0));
      const chg = await c.read();
      const chgPl = chg.payload || chg.raw;
      assert.notStrictEqual(chgPl[0], 0xff, 'CHANGE_USER 应成功');

      // 切换后对旧句柄发 COM_STMT_EXECUTE(0x17)：无参，空 null bitmap
      const head = Buffer.alloc(9);
      head.writeUInt32LE(st.stmtId, 0); head[4] = 0; head.writeUInt32LE(1, 5);
      c.sock.write(h.frame(Buffer.concat([Buffer.from([0x17]), head, Buffer.alloc(0), Buffer.from([0x00])]), 0));
      const p = await c.read();
      const pl = p.payload || p.raw;
      assert.strictEqual(pl[0], 0xff, '旧句柄应回错误包');
      assert.strictEqual(pl.readUInt16LE(1), 1243, '错误码应为 1243 Unknown prepared statement handler');
    } finally {
      c.sock.destroy();
      await new Promise(r => srv.close(r));
    }
  });

  // ---------- A9-C#8：$expr 实现 $in/$and/$or/$not 等聚合表达式算子 ----------
  await t('audit9 A9-C#8 $expr $in/$and/$or/$not 按语义求值', async () => {
    const srv = createMongoServer({ port: 0, dataDir: ':memory:' });
    try {
      const eng = await srv._getEngine('test');
      await eng.createTable('c', {});
      await srv._dispatch('insert', { insert: 'c', $db: 'test', documents: [1, 2, 3, 4, 5].map(n => ({ _id: n, n })) });
      const ids = async filter => {
        const r = await srv._dispatch('find', { find: 'c', $db: 'test', filter });
        return r.cursor.firstBatch.map(d => d._id);
      };
      assert.deepStrictEqual(await ids({ $expr: { $in: ['$n', [1, 2, 3]] } }), [1, 2, 3]);
      assert.deepStrictEqual(await ids({ $expr: { $and: [{ $gt: ['$n', 1] }, { $lt: ['$n', 4] }] } }), [2, 3]);
      assert.deepStrictEqual(await ids({ $expr: { $or: [{ $lt: ['$n', 2] }, { $gt: ['$n', 4] }] } }), [1, 5]);
      assert.deepStrictEqual(await ids({ $expr: { $not: { $gt: ['$n', 3] } } }), [1, 2, 3]);
    } finally { srv.close(); }
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error('FATAL', e); process.exit(1); });
