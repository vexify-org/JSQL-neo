/* audit17 PR08 回归测试：MySQL 线协议 5 条（P2×4 + P3×1）
   U3-02 [P2] 无主键表不再向 SELECT * / SHOW COLUMNS / DESCRIBE / SHOW CREATE TABLE /
              information_schema 泄漏内部隐式 id 列（引擎内部仍保留行定位主键）；
   U3-03 [P2] BLOB 列通告 binary 字符集并按原始字节编码，mysql2 读回 Buffer，0xff 等字节往返无损；
   U3-04 [P2] DECIMAL/NUMERIC 通告 NEWDECIMAL(246)，mysql2 默认按字符串回传，不经过 double；
   U3-15 [P2] BIGINT 结果集中含超 2^53-1 的值时通告 NEWDECIMAL 按字符串回传，整数不失真；
   U3-14 [P3] SHOW INDEX 的 Seq_in_index 按索引内列序号从 1 开始（不再跨索引累加）。
   经 mysql2 真实驱动直连 createMysqlServer；驱动不在 NODE_PATH 时整组 skip。 */
const path = require('path');
const net = require('net');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
const { createMysqlServer } = require(path.join(ROOT, 'lib', 'mysql_server.js'));

let mysql = null;
try { mysql = require('mysql2/promise'); } catch { mysql = null; }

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

(async () => {
  if (!mysql) { console.log('skipped: mysql2 驱动不在 NODE_PATH'); return; }

  const port = await freePort();
  const server = createMysqlServer({ port, host: '127.0.0.1', noAuth: true, dataDir: ':memory:' });
  await new Promise((res) => server.listen(res));
  const conn = await mysql.createConnection({ host: '127.0.0.1', port, user: 'root' });
  try {
    await conn.query('CREATE DATABASE app');
    await conn.query('USE app');

    // ---------- U3-02 [P2]：无主键表不泄漏隐式 id ----------
    await t('audit17 U3-02 无主键表 SELECT */SHOW COLUMNS/SHOW CREATE TABLE/information_schema 不含隐式 id', async () => {
      await conn.query('CREATE TABLE plain (a INT, b TEXT)');
      await conn.query("INSERT INTO plain VALUES (7, 'seven')");
      const [rows, fields] = await conn.query('SELECT * FROM plain');
      assert.deepStrictEqual(rows, [{ a: 7, b: 'seven' }]);
      assert.deepStrictEqual(fields.map(f => f.name), ['a', 'b']);

      const [cols] = await conn.query('SHOW COLUMNS FROM plain');
      assert.deepStrictEqual(cols.map(c => c.Field), ['a', 'b']);

      const [desc] = await conn.query('DESCRIBE plain');
      assert.deepStrictEqual(desc.map(c => c.Field), ['a', 'b']);

      const [ddl] = await conn.query('SHOW CREATE TABLE plain');
      const text = ddl[0]['Create Table'];
      assert.ok(!/`id`/.test(text), 'SHOW CREATE TABLE 不应含隐式 id: ' + text);
      assert.ok(/`a` int/.test(text) && /`b` text/.test(text), '应保留声明列: ' + text);

      const [isCols] = await conn.query(
        "SELECT COLUMN_NAME FROM information_schema.columns WHERE table_name = 'plain' ORDER BY ORDINAL_POSITION");
      assert.deepStrictEqual(isCols.map(r => r.COLUMN_NAME), ['a', 'b']);

      const [isIdx] = await conn.query("SELECT * FROM information_schema.statistics WHERE table_name = 'plain'");
      assert.strictEqual(isIdx.length, 0, '无主键/索引表不应出现 PRIMARY 索引行');

      // 内部行定位仍工作：UPDATE/DELETE 能正常命中
      const [upd] = await conn.query('UPDATE plain SET b = ? WHERE a = 7', ['updated']);
      assert.strictEqual(upd.affectedRows, 1);
      const [after] = await conn.query('SELECT * FROM plain');
      assert.deepStrictEqual(after, [{ a: 7, b: 'updated' }]);
    });

    // ---------- U3-03 [P2]：BLOB 按 Buffer 读回且字节无损 ----------
    await t('audit17 U3-03 BLOB 读回 Buffer，非 UTF-8 字节（0xff）往返无损', async () => {
      await conn.query('CREATE TABLE bt (id INT PRIMARY KEY, payload BLOB, small TINYBLOB, txt TEXT)');
      const raw = Buffer.from([0x00, 0x01, 0xff, 0x02, 0x7f, 0x00]);
      await conn.query('INSERT INTO bt (id, payload, small, txt) VALUES (?, ?, ?, ?)', [1, raw, raw, 'héllo']);
      await conn.query("INSERT INTO bt (id, payload, small, txt) VALUES (2, x'0001ff027f00', x'00ff', 'text')");
      const [rows, fields] = await conn.query('SELECT * FROM bt ORDER BY id');
      for (const row of rows) {
        assert.ok(Buffer.isBuffer(row.payload), 'payload 应为 Buffer，实际 ' + typeof row.payload);
        assert.strictEqual(row.payload.toString('hex'), '0001ff027f00', 'BLOB 字节应无损');
        assert.ok(Buffer.isBuffer(row.small), 'TINYBLOB 应为 Buffer');
      }
      assert.strictEqual(rows[0].small.toString('hex'), '0001ff027f00');
      assert.strictEqual(rows[1].small.toString('hex'), '00ff');
      // TEXT 仍按文本（utf8）回传字符串，不随 BLOB 变 Buffer
      assert.strictEqual(rows[0].txt, 'héllo');
      const byName = Object.fromEntries(fields.map(f => [f.name, f]));
      assert.strictEqual(byName.payload.columnType, 252, 'BLOB 类型码应为 252');
      assert.strictEqual(byName.payload.characterSet, 63, 'BLOB 列字符集应为 binary(63)');
      assert.notStrictEqual(byName.txt.characterSet, 63, 'TEXT 列不应通告 binary 字符集');
      // 预处理（二进制结果集）路径同样保持字节无损
      const [exRows] = await conn.execute('SELECT id, payload FROM bt WHERE id = 1');
      assert.ok(Buffer.isBuffer(exRows[0].payload) && exRows[0].payload.toString('hex') === '0001ff027f00',
        'execute 路径 BLOB 字节应无损');
    });

    // ---------- U3-04 [P2]：DECIMAL 以字符串回传 ----------
    await t('audit17 U3-04 DECIMAL/NUMERIC 读回字符串（NEWDECIMAL 246），DOUBLE 仍为 number', async () => {
      await conn.query('CREATE TABLE money (id INT PRIMARY KEY, dec DECIMAL(16,2), dbl DOUBLE)');
      await conn.query('INSERT INTO money VALUES (1, 1234.56, 1.5)');
      const [rows, fields] = await conn.query('SELECT * FROM money');
      assert.strictEqual(rows[0].dec, '1234.56', 'DECIMAL 应回传字符串');
      assert.strictEqual(typeof rows[0].dec, 'string');
      assert.strictEqual(typeof rows[0].dbl, 'number', 'DOUBLE 仍应为 number');
      const byName = Object.fromEntries(fields.map(f => [f.name, f]));
      assert.strictEqual(byName.dec.columnType, 246, 'DECIMAL 类型码应为 NEWDECIMAL(246)');
      assert.strictEqual(byName.dbl.columnType, 5, 'DOUBLE 仍为 5');
    });

    // ---------- U3-15 [P2]：超 2^53 的 BIGINT 不失真 ----------
    await t('audit17 U3-15 BIGINT 超 2^53-1 时以字符串回传（不丢低位），安全范围仍保持 LONGLONG/number', async () => {
      await conn.query('CREATE TABLE bigs (id INT PRIMARY KEY, bi BIGINT)');
      const vals = ['9007199254740993', '9223372036854775807', '-9007199254740993'];
      for (let i = 0; i < vals.length; i++) await conn.query(`INSERT INTO bigs VALUES (${i + 1}, ${vals[i]})`);
      const [rows, fields] = await conn.query('SELECT bi FROM bigs ORDER BY id');
      assert.deepStrictEqual(rows.map(r => r.bi), ['9007199254740993', '9223372036854775807', '-9007199254740993']);
      assert.strictEqual(fields[0].columnType, 246, '超安全范围时应通告 NEWDECIMAL 以字符串回传');
      await conn.query('CREATE TABLE smallbig (id INT PRIMARY KEY, bi BIGINT)');
      await conn.query('INSERT INTO smallbig VALUES (1, 42)');
      const [sr, sf] = await conn.query('SELECT bi FROM smallbig');
      assert.strictEqual(sr[0].bi, 42);
      assert.strictEqual(sf[0].columnType, 8, '安全范围内 BIGINT 仍保持 LONGLONG(8)');
    });

    // ---------- U3-14 [P3]：Seq_in_index 按索引内序号 ----------
    await t('audit17 U3-14 SHOW INDEX / information_schema.statistics 的 Seq_in_index 均为索引内序号 1', async () => {
      await conn.query('CREATE TABLE idx (id INT PRIMARY KEY, name VARCHAR(20) UNIQUE, email VARCHAR(30), tenant INT)');
      await conn.query('CREATE UNIQUE INDEX em ON idx(email)');
      await conn.query('CREATE INDEX multi ON idx(tenant, email)');
      const [rows] = await conn.query('SHOW INDEX FROM idx');
      const byKey = {};
      for (const r of rows) (byKey[r.Key_name] = byKey[r.Key_name] || []).push(r.Seq_in_index);
      assert.deepStrictEqual(byKey.PRIMARY, [1]);
      assert.deepStrictEqual(byKey.name, [1], '第二个索引 name 的 Seq_in_index 应为 1');
      assert.deepStrictEqual(byKey.em, [1], '唯一索引 em 的 Seq_in_index 应为 1');
      assert.deepStrictEqual(byKey.multi, [1, 2], '多列索引应按列内序号 1,2');

      const [st] = await conn.query(
        "SELECT INDEX_NAME, SEQ_IN_INDEX FROM information_schema.statistics WHERE table_name = 'idx' ORDER BY INDEX_NAME, SEQ_IN_INDEX");
      const stByKey = {};
      for (const r of st) (stByKey[r.INDEX_NAME] = stByKey[r.INDEX_NAME] || []).push(r.SEQ_IN_INDEX);
      assert.deepStrictEqual(stByKey.name || stByKey.NAME, [1]);
      assert.deepStrictEqual(stByKey.multi || stByKey.MULTI, [1, 2]);
    });
  } finally {
    try { await conn.end(); } catch { /* 忽略 */ }
    await new Promise((res) => server.close(res));
  }

  console.log(`\n${failed === 0 ? 'ALL PASS' : 'FAILURES'} — ${passed} passed, ${failed} failed\n`);
  if (failed > 0) process.exit(1);
})().catch((e) => { console.error(e && e.stack || e); process.exit(1); });