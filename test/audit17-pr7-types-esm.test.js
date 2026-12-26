/* audit17 PR07 回归测试：类型声明 / ESM 导出面 5 条
   U1-03 [P2] migrate 三个导出函数实为 async，d.ts 必须标 Promise；
   U1-05 [P3] d.ts Query 不再声明运行时没有的 exec()/then()，补 select()/toSQL()；
   U1-06 [P3] d.ts Table 补 findOne/findById/describe/toJSON/createIndex/dropIndex；
   U1-07 [P3] d.ts Database.removeWhere 返回 { ok, count }，并补标运行时方法；
   U1-09 [P3] ESM 具名导入 import { Database, executeSQL } from 'jsql-neo' 可用。
   只读类型声明 + 公共 API，不依赖外部驱动。 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const jsql = require(path.join(ROOT, 'index.js'));
const migrate = require(path.join(ROOT, 'lib', 'migrate.js'));
const dts = fs.readFileSync(path.join(ROOT, 'index.d.ts'), 'utf8');

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`ok - ${name}`); }
  catch (e) { failed++; console.error(`not ok - ${name}\n  ${(e && e.message) || e}`); }
}

// 截取 d.ts 里某个 class / interface 的声明块（到下一个顶层 `export class|interface|const|function` 之前）
function dtsBlock(kind, name) {
  const re = new RegExp(`export ${kind} ${name}\\b[\\s\\S]*?\\n  \\}\\n`);
  const m = dts.match(re);
  assert.ok(m, `index.d.ts 缺少 ${kind} ${name}`);
  return m[0];
}

(async () => {
  // ---------- U1-03 [P2]：migrate 导出函数声明为 Promise ----------
  await t('audit17 U1-03 migrate.exportTableToCSV/exportTableToJSON/exportAllToJSON 运行时返回 Promise', async () => {
    const db = new jsql.Database(':memory:');
    await db.createTable('users', { id: { type: 'integer', primaryKey: true, autoIncrement: true }, name: { type: 'string' } });
    await db.insert('users', { name: 'Alice' });
    const pCsv = migrate.exportTableToCSV(db, 'users');
    assert.ok(pCsv instanceof Promise, 'exportTableToCSV 应返回 Promise');
    assert.strictEqual(typeof (await pCsv), 'string');
    const pJson = migrate.exportTableToJSON(db, 'users');
    assert.ok(pJson instanceof Promise, 'exportTableToJSON 应返回 Promise');
    const j = await pJson;
    assert.ok(Array.isArray(j.rows) && j.schema, '应返回 { table, schema, rows }');
    const pAll = migrate.exportAllToJSON(db);
    assert.ok(pAll instanceof Promise, 'exportAllToJSON 应返回 Promise');
    assert.ok((await pAll).users, '应含 users 表');
  });

  await t('audit17 U1-03 index.d.ts 三个 migrate 导出声明均为 Promise', async () => {
    for (const sig of [
      'export function exportTableToJSON(db: unknown, table: string): Promise<{ table: string; schema: unknown; rows: unknown[] }>;',
      'export function exportAllToJSON(db: unknown): Promise<Record<string, unknown>>;',
      'export function exportTableToCSV(db: unknown, table: string): Promise<string>;',
    ]) assert.ok(dts.includes(sig), `缺少声明: ${sig}`);
    const tools = dtsBlock('interface', 'MigrateTools');
    assert.ok(/exportTableToJSON\([^)]*\): Promise</.test(tools), 'MigrateTools.exportTableToJSON 应为 Promise');
    assert.ok(/exportAllToJSON\([^)]*\): Promise</.test(tools), 'MigrateTools.exportAllToJSON 应为 Promise');
    assert.ok(/exportTableToCSV\([^)]*\): Promise<string>/.test(tools), 'MigrateTools.exportTableToCSV 应为 Promise');
  });

  // ---------- U1-05 [P3]：Query d.ts 与运行时一致 ----------
  await t('audit17 U1-05 Query d.ts 去掉 exec()/then()，补 select()/toSQL()', async () => {
    const qb = dtsBlock('class', 'Query');
    assert.ok(!/\bexec\s*\(/.test(qb), 'Query 不应再声明运行时不存在的 exec()');
    assert.ok(!/\bthen\s*\(/.test(qb), 'Query 不应声明 then()（会误导可 await）');
    assert.ok(/\bselect\s*\(/.test(qb), 'Query 应声明 select()');
    assert.ok(/\btoSQL\s*\(\s*\)/.test(qb), 'Query 应声明 toSQL()');
  });

  await t('audit17 U1-05 Query 运行时存在 select/toSQL，且不存在 exec/then', async () => {
    assert.strictEqual(typeof jsql.Query.prototype.select, 'function');
    assert.strictEqual(typeof jsql.Query.prototype.toSQL, 'function');
    assert.strictEqual(jsql.Query.prototype.exec, undefined);
    assert.strictEqual(jsql.Query.prototype.then, undefined);
    const db = new jsql.Database(':memory:');
    await db.createTable('users', { id: { type: 'integer', primaryKey: true, autoIncrement: true }, name: { type: 'string' } });
    await db.insert('users', { name: 'Alice' });
    const q = new jsql.Query(db._tables.users).select(['id']).where({ name: 'Alice' });
    assert.deepStrictEqual(q.get(), [{ id: 1 }]);
    assert.strictEqual(typeof q.toSQL(), 'string');
  });

  // ---------- U1-06 [P3]：Table d.ts 补方法 ----------
  await t('audit17 U1-06 Table d.ts 补 findOne/findById/describe/toJSON/createIndex/dropIndex', async () => {
    const tb = dtsBlock('class', 'Table');
    for (const m of ['findOne', 'findById', 'describe', 'toJSON', 'createIndex', 'dropIndex']) {
      const re = new RegExp(`\\b${m}\\s*\\(`);
      assert.ok(re.test(tb), `Table d.ts 缺少 ${m}()`);
    }
  });

  await t('audit17 U1-06 Table 运行时方法可用且返回形状符合声明', async () => {
    const db = new jsql.Database(':memory:');
    await db.createTable('users', { id: { type: 'integer', primaryKey: true, autoIncrement: true }, name: { type: 'string' } });
    const table = db._tables.users;
    for (const m of ['findOne', 'findById', 'describe', 'toJSON', 'createIndex', 'dropIndex']) {
      assert.strictEqual(typeof table[m], 'function', `Table 运行时缺少 ${m}()`);
    }
    const row = table.insert({ name: 'Alice' });
    assert.deepStrictEqual(table.findOne({ name: 'Alice' }), row);
    assert.deepStrictEqual(table.findById(row.id), row);
    assert.deepStrictEqual(table.toJSON(), [row]);
    const desc = table.describe();
    assert.strictEqual(desc.name, 'users');
    assert.ok(desc.columns && desc.columns.id, 'describe() 应含 columns');
    assert.doesNotThrow(() => table.createIndex('name'));
    assert.doesNotThrow(() => table.dropIndex('name'));
  });

  // ---------- U1-07 [P3]：Database.removeWhere 返回类型 + 漏标方法 ----------
  await t('audit17 U1-07 Database.removeWhere 声明返回 { ok, count }，与运行时一致', async () => {
    const dbBlock = dtsBlock('class', 'Database');
    const m = dbBlock.match(/removeWhere\([^)]*\):\s*([^\n]+);/);
    assert.ok(m, 'Database 应声明 removeWhere');
    assert.ok(/Promise<\{\s*ok:\s*boolean;\s*count:\s*number\s*\}>/.test(m[1]), 'removeWhere 应声明 Promise<{ ok: boolean; count: number }>，实际: ' + m[1]);
    const db = new jsql.Database(':memory:');
    await db.createTable('users', { id: { type: 'integer', primaryKey: true, autoIncrement: true }, name: { type: 'string' } });
    await db.insert('users', { name: 'zz' });
    const r = await db.removeWhere('users', { name: 'zz' });
    assert.deepStrictEqual(r, { ok: true, count: 1 });
  });

  await t('audit17 U1-07 Database d.ts 补标运行时方法', async () => {
    const dbBlock = dtsBlock('class', 'Database');
    for (const m of ['insertMany', 'findById', 'findByIds', 'updateById', 'removeById', 'truncate', 'renameTable',
      'save', 'backup', 'restore', 'export', 'import', 'flush', 'close', 'hasTable', 'start', 'stop']) {
      const re = new RegExp(`\\b${m}\\s*\\(`);
      assert.ok(re.test(dbBlock), `Database d.ts 缺少 ${m}()`);
      assert.strictEqual(typeof jsql.Database.prototype[m], 'function', `Database 运行时缺少 ${m}()`);
    }
  });

  // ---------- U1-09 [P3]：ESM 具名导入 ----------
  await t('audit17 U1-09 ESM 具名导入 Database/executeSQL/Query/Table/JSQL 均为定义好的绑定', async () => {
    const tmp = path.join(os.tmpdir(), `jsql-audit17-pr7-${process.pid}.mjs`);
    const idxUrl = require('url').pathToFileURL(path.join(ROOT, 'index.js')).href;
    fs.writeFileSync(tmp, `
import def, { JSQL, Database, executeSQL, Query, Table, migrate } from ${JSON.stringify(idxUrl)};
console.log(JSON.stringify({
  JSQL: typeof JSQL, Database: typeof Database, executeSQL: typeof executeSQL,
  Query: typeof Query, Table: typeof Table, migrateCsv: typeof migrate.exportTableToCSV,
  defaultDatabase: typeof def.Database
}));
`);
    try {
      const r = spawnSync(process.execPath, [tmp], { encoding: 'utf8', env: Object.assign({}, process.env, { JSQL_NO_STAR_NAG: '1' }), timeout: 30000 });
      assert.strictEqual(r.status, 0, 'ESM 子进程失败: ' + r.stderr);
      const got = JSON.parse(r.stdout.trim());
      for (const [k, v] of Object.entries(got)) assert.strictEqual(v, 'function', `ESM 具名导入 ${k} 应为 function，实际 ${v}`);
    } finally { try { fs.unlinkSync(tmp); } catch { /* 忽略 */ } }
  });

  console.log(`\n${failed === 0 ? 'ALL PASS' : 'FAILURES'} — ${passed} passed, ${failed} failed\n`);
  if (failed > 0) process.exit(1);
})();