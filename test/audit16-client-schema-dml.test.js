/*
 * audit16 · 客户端矩阵 schema 归一化回归
 *   node test/audit16-client-schema-dml.test.js
 *
 * 背景：WASM / Native 客户端 createTable(name, { 列: 'integer primary key' })
 * 时把用户传入的对象**原样**存进 _schemas，列定义仍是字符串。
 * executeSQL 用 schema[col].primaryKey 找主键列，取不到 → pkCols 为空 →
 * SQL UPDATE/DELETE 把「整行对象」当 id 传给 updateById/removeById，
 * 写入被存储层丢弃，affectedRows 却返回 1（静默无效）；
 * 同理 UNIQUE 等约束标记读不到，重复值直接落库。
 */
const path = require('path');
const ROOT = path.join(__dirname, '..');

let passed = 0, failed = 0;
function ok(name, cond, extra) {
  if (cond) { passed++; console.log('[OK]', name); }
  else { failed++; console.log('[FAIL]', name, extra !== undefined ? JSON.stringify(extra) : ''); }
}

async function runClient(label, JSQL) {
  const db = new JSQL({ modules: false });
  await db.start();
  await db.createTable('t', { id: 'integer primary key auto_increment', v: 'integer', email: 'string unique' });
  await db.insert('t', [{ v: 10, email: 'a' }, { v: 20, email: 'b' }]);

  const u = await db.query('UPDATE t SET v=99 WHERE id=1');
  ok(`${label} SQL UPDATE 落盘`, (await db.findById('t', 1)).v === 99, await db.find('t', {}));
  ok(`${label} SQL UPDATE affectedRows=1`, u.affectedRows === 1, u);

  const d = await db.query('DELETE FROM t WHERE id=2');
  ok(`${label} SQL DELETE 落盘`, (await db.count('t')) === 1, await db.find('t', {}));
  ok(`${label} SQL DELETE affectedRows=1`, d.affectedRows === 1, d);

  let dupUnique = null;
  try { await db.query("INSERT INTO t (v,email) VALUES (7,'a')"); } catch (e) { dupUnique = e; }
  ok(`${label} 对象 schema 的 UNIQUE 生效（1062）`, dupUnique && dupUnique.code === 1062, dupUnique && dupUnique.message);

  let dupPk = null;
  try { await db.query('INSERT INTO t (id,v,email) VALUES (1,5,\'c\')'); } catch (e) { dupPk = e; }
  ok(`${label} 显式重复主键仍报 1062`, dupPk && dupPk.code === 1062, dupPk && dupPk.message);

  await db.stop();
}

(async () => {
  const wasm = require(path.join(ROOT, 'lib', 'wasm_client'));
  await runClient('wasm', wasm.JSQL);

  const native = require(path.join(ROOT, 'lib', 'native_client'));
  if (native._nativeAvailable === true) await runClient('native', native.JSQL);
  else console.log('[SKIP] native 模块不可用，跳过 native 用例');

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error('ERR', e && e.stack || e); process.exit(1); });
