/*
 * audit11 PR08 回归测试：audit11 C/01、C/02、C/05、C/06（性能组）。
 *   node test/audit11-pr08.test.js
 *
 * 覆盖：
 *   C/01 [P2] 纯 COUNT(*) 整表计数下推到存储层行数，不再全表物化成 JS 对象再计数。
 *   C/02 [P2] 磁盘模式多行 INSERT/UPDATE/DELETE 不再每条语句强制整表刷盘，
 *             脏表交给既有调度合并落盘；批量装载不再超线性写放大。
 *   C/05 [P3] 单行 insert() 先入缓冲、达阈值再批量提交，不再每行一次绑定往返/全量 flush。
 *   C/06 [P3] 字符串/文本列等值条件参与哈希索引下推（JS Table 索引按 CI 折叠键）；
 *             回归唯一约束、大小写重名、索引增删与重排序。
 *
 * 正确性断言为主；性能阈值取宽松相对/绝对边界，避免在 CI 慢机上 flaky。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Database, JSQL, executeSQL } = require('../index.js');

let passed = 0, failed = 0;
function ok(name, cond, extra) {
  if (cond) { passed++; console.log('[OK]', name); }
  else { failed++; console.log('[FAIL]', name, extra !== undefined ? '→ ' + JSON.stringify(extra) : ''); }
}

const mkdir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'a11-pr08-'));
const rmdir = (d) => { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* 忽略 */ } };

function makeRows(n, seed = 1) {
  const rows = new Array(n);
  for (let i = 0; i < n; i++) {
    rows[i] = {
      code: `sku-${i}`,
      v: i,
      dept: `d${(i % 20) + 1}`,
      w: i % 3 === 0 ? null : i,
    };
  }
  return rows;
}

async function timeMs(fn) {
  const t0 = process.hrtime.bigint();
  await fn();
  return Number(process.hrtime.bigint() - t0) / 1e6;
}

const SQL_OPTS = { safety: false };

(async () => {
  // ------------------------------------------------------------------ C/01
  // 纯 COUNT(*) 整表计数轻量路径：结果正确 + 不退化到全表物化量级。
  {
    const db = new Database(':memory:');
    try {
      await executeSQL(db, 'CREATE TABLE t (code TEXT, v INT, dept TEXT, w INT)', SQL_OPTS);
      await db.insertMany('t', makeRows(5000));

      let r = await executeSQL(db, 'SELECT COUNT(*) c FROM t', SQL_OPTS);
      ok('C/01 COUNT(*) 返回全表行数', Number(r.raw[0].c) === 5000, r.raw[0]);

      r = await executeSQL(db, 'SELECT COUNT(*) c FROM t WHERE v >= 2500', SQL_OPTS);
      ok('C/01 带 WHERE 的 COUNT(*) 走通用路径且计数正确', Number(r.raw[0].c) === 2500, r.raw[0]);

      r = await executeSQL(db, 'SELECT COUNT(*) c, COUNT(v) cv FROM t', SQL_OPTS);
      ok('C/01 混合聚合（COUNT(*)+COUNT(列)）结果正确',
        Number(r.raw[0].c) === 5000 && Number(r.raw[0].cv) === 5000, r.raw[0]);

      // 性能宽松阈值：SQL COUNT(*) 不应比存储层直连 count 慢出两个数量级。
      const apiMs = await timeMs(() => db.count('t'));
      const sqlMs = await timeMs(() => executeSQL(db, 'SELECT COUNT(*) c FROM t', SQL_OPTS));
      ok('C/01 COUNT(*) SQL 路径相对直连计数在宽松阈值内',
        sqlMs < Math.max(80, apiMs * 30), { apiMs: +apiMs.toFixed(2), sqlMs: +sqlMs.toFixed(2) });
    } finally { await db.close(); }
  }

  // ------------------------------------------------------------------ C/02
  // 磁盘多行 INSERT 不再逐条强制整表刷盘；落库结果正确、重开不丢。
  {
    const dir = mkdir();
    let db = new Database(dir, { mode: 'disk', wal: true, fileLock: false });
    try {
      await executeSQL(db, 'CREATE TABLE t (code TEXT, v INT, dept TEXT, w INT)', SQL_OPTS);
      const rows = makeRows(2000);
      // 每 500 行一条多行 INSERT SQL（无主键表）
      for (let i = 0; i < rows.length; i += 500) {
        const chunk = rows.slice(i, i + 500);
        const vals = chunk.map(x => `('${x.code}',${x.v},'${x.dept}',${x.w === null ? 'NULL' : x.w})`).join(',');
        await executeSQL(db, `INSERT INTO t (code,v,dept,w) VALUES ${vals}`, SQL_OPTS);
      }
      ok('C/02 SQL 多行 INSERT 落库行数正确', await db.count('t') === 2000, await db.count('t'));
      let r = await executeSQL(db, "SELECT code,v FROM t WHERE code='sku-1999'", SQL_OPTS);
      ok('C/02 SQL 插入的行可按字符串等值回查', r.rowCount === 1 && Number(r.raw[0].v) === rows[1999].v, r.raw[0]);
    } finally { await db.close(); }

    // 重开库：调度刷盘合并后数据仍持久化
    db = new Database(dir, { mode: 'disk', wal: true, fileLock: false });
    try {
      ok('C/02 重开库后插入数据未丢失', await db.count('t') === 2000, await db.count('t'));
    } finally { await db.close(); rmdir(dir); }

    // 性能宽松阈值：SQL 批量装载相对 insertMany 不应再出现数十倍写放大。
    const dir2 = mkdir();
    const db2 = new Database(dir2, { mode: 'disk', wal: true, fileLock: false });
    try {
      await executeSQL(db2, 'CREATE TABLE b (code TEXT, v INT, dept TEXT, w INT)', SQL_OPTS);
      const rows = makeRows(2000);
      const manyMs = await timeMs(() => db2.insertMany('b', rows));
      await executeSQL(db2, 'DELETE FROM b', SQL_OPTS);
      const sqlMs = await timeMs(async () => {
        for (let i = 0; i < rows.length; i += 500) {
          const chunk = rows.slice(i, i + 500);
          const vals = chunk.map(x => `('${x.code}',${x.v},'${x.dept}',${x.w === null ? 'NULL' : x.w})`).join(',');
          await executeSQL(db2, `INSERT INTO b (code,v,dept,w) VALUES ${vals}`, SQL_OPTS);
        }
      });
      ok('C/02 SQL 批量装载相对 insertMany 在宽松阈值内',
        sqlMs < Math.max(1500, manyMs * 12), { manyMs: +manyMs.toFixed(2), sqlMs: +sqlMs.toFixed(2) });
    } finally { await db2.close(); rmdir(dir2); }
  }

  // ------------------------------------------------------------------ C/05
  // 单行 insert() 缓冲合并：逐行写入结果正确，吞吐接近批量路径。
  {
    // WASM（内存绑定层）路径
    const wasm = new JSQL({ mode: 'memory' });
    await wasm.start();
    try {
      await wasm.createTable('t', { code: { type: 'string' }, v: { type: 'integer' }, dept: { type: 'string' }, w: { type: 'integer' } });
      const rows = makeRows(1500);
      for (const r of rows) await wasm.insert('t', r);
      ok('C/05 WASM 逐行 insert 后行数正确', await wasm.count('t') === 1500, await wasm.count('t'));
      const r = await wasm.query("SELECT code,v FROM t WHERE code='sku-1499'");
      ok('C/05 WASM 缓冲中的逐行写入可被查询读到', r.rowCount === 1, r.raw && r.raw[0]);

      const loopMs = await timeMs(async () => {
        for (const r of makeRows(1500, 2)) await wasm.insert('t', r);
      });
      const batchMs = await timeMs(() => wasm.insertMany('t', makeRows(1500, 3)));
      ok('C/05 逐行写入相对批量 insertMany 在宽松吞吐阈值内',
        loopMs < Math.max(1000, batchMs * 5), { loopMs: +loopMs.toFixed(2), batchMs: +batchMs.toFixed(2) });
    } finally { await wasm.stop(); }

    // JS 磁盘引擎单行路径
    const db = new Database(':memory:');
    try {
      await executeSQL(db, 'CREATE TABLE d (code TEXT, v INT)', SQL_OPTS);
      for (let i = 0; i < 1000; i++) await db.insert('d', { code: `sku-${i}`, v: i });
      ok('C/05 JS 引擎逐行 insert 后行数正确', await db.count('d') === 1000, await db.count('d'));
    } finally { await db.close(); }
  }

  // ------------------------------------------------------------------ C/06
  // 字符串等值走哈希索引下推；CI 匹配、唯一约束、索引增删、重排序回归。
  {
    const db = new Database(':memory:');
    try {
      await executeSQL(db, 'CREATE TABLE t (code TEXT, v INT, dept TEXT)', SQL_OPTS);
      await db.insertMany('t', makeRows(5000));
      await executeSQL(db, 'CREATE INDEX idx_v ON t(v)', SQL_OPTS);
      await executeSQL(db, 'CREATE INDEX idx_code ON t(code)', SQL_OPTS);

      let r = await executeSQL(db, 'SELECT code,v FROM t WHERE v=4999', SQL_OPTS);
      ok('C/06 整型等值仍命中索引', r.rowCount === 1 && r.raw[0].code === 'sku-4999', r.raw[0]);

      r = await executeSQL(db, "SELECT code,v FROM t WHERE code='sku-4999'", SQL_OPTS);
      ok('C/06 字符串等值命中哈希索引并返回正确行', r.rowCount === 1 && Number(r.raw[0].v) === 4999, r.raw[0]);

      // 性能宽松阈值：索引字符串等值不应慢于整型等值的数个量级。
      const intMs = await timeMs(() => executeSQL(db, 'SELECT code,v FROM t WHERE v=4999', SQL_OPTS));
      const strMs = await timeMs(() => executeSQL(db, "SELECT code,v FROM t WHERE code='sku-4999'", SQL_OPTS));
      ok('C/06 字符串索引查询相对整型索引查询在宽松阈值内',
        strMs < Math.max(30, intMs * 5), { intMs: +intMs.toFixed(2), strMs: +strMs.toFixed(2) });

      // CI 大小写等价：'Alpha' 与 'alpha' 在 `code='alpha'` 下都应命中（SQL ciEq 复筛）
      await executeSQL(db, "INSERT INTO t (code,v,dept) VALUES ('Alpha',9001,'c1'), ('alpha',9002,'c1'), ('Beta',9003,'c2')", SQL_OPTS);
      r = await executeSQL(db, "SELECT code,v FROM t WHERE code='alpha'", SQL_OPTS);
      ok('C/06 CI 等值命中大小写等价两行', r.rowCount === 2, r.raw);
      r = await executeSQL(db, "SELECT code,v FROM t WHERE code='Beta'", SQL_OPTS);
      ok('C/06 精确等值不误命中其它大小写行', r.rowCount === 1 && r.raw[0].code === 'Beta', r.raw[0]);

      // 唯一约束：CI 折叠键下 'a' 与 'A' 视为重复（ER_DUP_ENTRY 1062）
      await executeSQL(db, 'CREATE TABLE u (name TEXT UNIQUE)', SQL_OPTS);
      await executeSQL(db, "INSERT INTO u VALUES ('a')", SQL_OPTS);
      let dup = null;
      try { await executeSQL(db, "INSERT INTO u VALUES ('A')", SQL_OPTS); } catch (e) { dup = e; }
      ok('C/06 唯一约束拒绝大小写重名（1062）', !!dup && dup.code === 1062 && /Duplicate entry/.test(dup.message),
        dup && dup.message);

      // 索引增删：DROP INDEX 后等值查询仍走全表 CI 求值且结果正确
      await executeSQL(db, 'DROP INDEX idx_code ON t', SQL_OPTS);
      r = await executeSQL(db, "SELECT code,v FROM t WHERE code='alpha'", SQL_OPTS);
      ok('C/06 删除索引后字符串等值仍正确（CI 全表求值）', r.rowCount === 2, r.raw);

      // 重排序：ORDER BY 下标列排序结果正确
      r = await executeSQL(db, 'SELECT code,v FROM t ORDER BY v DESC LIMIT 3', SQL_OPTS);
      const vs = r.raw.map(x => Number(x.v));
      ok('C/06 ORDER BY 重排序结果递减', vs[0] > vs[1] && vs[1] > vs[2], vs);
    } finally { await db.close(); }
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
})().catch(e => { console.error('FATAL', e); process.exit(1); });
