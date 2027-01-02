/* audit23 S16 回归测试（A23-S16-01 .. 16，14 已去重剔除）
 *
 * 每条用例名带对应缺陷 ID；以本 worktree 源码为准（require('../index.js') /
 * '../lib/...')。只用 Node 内置模块 + 仓库自身代码，无 NODE_PATH 依赖，
 * 可直接 `node test/audit23-s16.test.js` 退出 0。
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Database, executeSQL, parseSQL, AST, JSQLFormat } = require('../index.js');
const { createError } = require('../lib/errors.js');
const dt = require('../lib/date-types.js');

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`ok - ${name}`); }
  catch (e) { failed++; console.error(`not ok - ${name}\n  ${(e && e.stack) || e}`); }
}

async function freshTable(sql, rows = []) {
  const db = new Database(':memory:');
  await executeSQL(db, sql || 'CREATE TABLE t (id INT, v INT, grp TEXT)', { safety: false });
  const t = db._ensureTable('t');
  for (const r of rows) t.insert(r);
  return { db, t };
}

(async () => {
  // A23-S16-01：窗口函数列不得回写到 Table 内部存储行对象上，污染持久化行。
  await t('A23-S16-01 window() 结果列不污染存储行', async () => {
    const { db, t } = await freshTable(null, [
      { id: 1, v: 10, grp: 'a' },
      { id: 2, v: 20, grp: 'b' },
    ]);
    t.where({}).window('rowNumber', 'v', 'grp').get();
    const leaked = t._rows.some(r => '_row_number' in r || '_rank' in r || '_dense_rank' in r);
    assert.strictEqual(leaked, false, '存储行不应带窗口内部列');
    assert.deepStrictEqual(t._rows.map(r => Object.keys(r).sort()), [['grp', 'id', 'v'], ['grp', 'id', 'v']]);
    db.close();
  });

  // A23-S16-02：paginate() 对非法 perPage（0/负数/NaN/非数字）抛业务错误，不产出
  // Infinity/负数/NaN 的 totalPages。
  await t('A23-S16-02 paginate() 非法 perPage 抛受控错误', async () => {
    const { db, t } = await freshTable(null, [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }]);
    for (const perPage of [0, -2, NaN, 'x']) {
      let err = null;
      try { t.where({}).paginate(1, perPage); } catch (e) { err = e; }
      assert.ok(err, `perPage=${String(perPage)} 应抛错`);
      assert.ok(err instanceof Error && err.code !== undefined, '应为带 code 的 JSQL_Error');
      assert.notStrictEqual(err instanceof TypeError, true);
    }
    // 合法分页仍正常
    const res = t.where({}).paginate(1, 2);
    assert.strictEqual(res.totalPages, 2);
    assert.strictEqual(res.rows.length, 2);
    db.close();
  });

  // A23-S16-03：exists() 在 get() 抛错后也必须恢复 _limitCount（try/finally）。
  await t('A23-S16-03 exists() 抛错后恢复 _limitCount', async () => {
    const { db, t } = await freshTable(null, [{ id: 1 }, { id: 2 }]);
    const q = t.where({ id: 1 });
    const prev = q._limitCount;
    const origGet = q.get.bind(q);
    q.get = () => { throw new Error('boom'); };
    let threw = false;
    try { q.exists(); } catch (_) { threw = true; }
    q.get = origGet;
    assert.strictEqual(threw, true);
    assert.strictEqual(q._limitCount, prev, '抛错后 _limitCount 必须恢复原值');
    db.close();
  });

  // A23-S16-04：distinct 去重键携带类型，number/string/boolean 等值不塌缩。
  await t('A23-S16-04 distinct() 按类型区分等值', async () => {
    const db = new Database(':memory:');
    // 空 schema 集合不做列类型归一，保留原始 JS 类型以验证 builder 去重键口径。
    const t = db._createTableSync('t', {});
    t.insert({ k: 1 });
    t.insert({ k: '1' });
    t.insert({ k: true });
    t.insert({ k: 'true' });
    const distinct = t.where({}).distinct('k').get().map(r => r.k);
    assert.strictEqual(distinct.length, 4);
    assert.deepStrictEqual(distinct, [1, '1', true, 'true']);
    db.close();
  });

  // A23-S16-05：case() 子句 when 为 null/undefined 时抛带 code 的业务错误，不抛裸 TypeError。
  await t('A23-S16-05 case() 非法 when 抛受控错误', async () => {
    const { db, t } = await freshTable(null, [{ id: 1, v: 10 }]);
    for (const when of [undefined, null]) {
      let err = null;
      try { t.where({}).case([{ when, then: 'x' }], 'd').as('cls').get(); } catch (e) { err = e; }
      assert.ok(err, `when=${String(when)} 应抛错`);
      assert.notStrictEqual(err instanceof TypeError, true);
      assert.ok(err.code !== undefined, '错误应带 code');
    }
    // 合法 CASE 仍可执行
    const rows = t.where({}).case([{ when: { v: { $gt: 1 } }, then: 'x' }], 'd').as('cls').get();
    assert.strictEqual(rows[0].cls, 'x');
    db.close();
  });

  // A23-S16-06：ast.tables() 收集 renameTable / createIndex / dropIndex / alterTable / dropView。
  await t('A23-S16-06 ast.tables() 覆盖 DDL/重命名节点', async () => {
    const samples = [
      ['RENAME TABLE x TO y', ['x', 'y']],
      ['CREATE INDEX ix ON t(a)', ['t']],
      ['DROP INDEX ix ON t', ['t']],
      ['ALTER TABLE t ADD COLUMN c INT', ['t']],
      ['DROP VIEW v', ['v']],
    ];
    for (const [sql, expect] of samples) {
      const ast = parseSQL(sql);
      const got = AST.tables(ast).sort();
      assert.deepStrictEqual(got, expect.slice().sort(), `${sql} 表名抽取`);
    }
  });

  // A23-S16-07：JSQL_Error.toJSON() 输出含 name 字段。
  await t('A23-S16-07 错误序列化保留 name', async () => {
    const err = createError('ER_NO_SUCH_TABLE', 't1');
    const json = JSON.parse(JSON.stringify(err));
    assert.ok('name' in json);
    assert.strictEqual(json.name, 'JSQL_Error');
  });

  // A23-S16-08：createError 实参不足时占位符回退，不残留字面 %s。
  await t('A23-S16-08 缺参占位符不残留 %s', async () => {
    const err = createError('ER_BAD_FIELD_ERROR', 'colA');
    assert.ok(!/%s/.test(err.message), `message 不应含字面 %s: ${err.message}`);
    // 参数充足时仍一对一替换
    const full = createError('ER_BAD_FIELD_ERROR', 'c1', 't1');
    assert.strictEqual(full.message, "Unknown column 'c1' in 't1'");
  });

  // A23-S16-09：validateTime 接受 Date 实例与数字（与 date/datetime/timestamp 同口径）。
  await t('A23-S16-09 validateTime 接受 Date 与数字', async () => {
    const d = new Date('2024-01-01T10:20:30Z');
    assert.strictEqual(dt.validateDateType(d, 'time', 'f'), '10:20:30');
    assert.strictEqual(dt.validateDateType(3723, 'time', 'f'), '01:02:03');
  });

  // A23-S16-10：formatDate(number) 与 validateTimestamp 秒/毫秒口径一致。
  await t('A23-S16-10 formatDate 数字 epoch 按秒解释', async () => {
    const sec = 1704067200; // 2024-01-01 00:00:00 UTC
    assert.strictEqual(dt.validateDateType(sec, 'timestamp', 'f'), sec);
    assert.strictEqual(dt.formatDate(sec, 'YYYY-MM-DD'), '2024-01-01');
  });

  // A23-S16-11：findRow 重开文件后按主键定位行（pkField 可从 schema 推导，且先打开文件）。
  await t('A23-S16-11 findRow 重开后按主键取行', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsql-s16-'));
    try {
      const file = path.join(dir, 't.jsql');
      const schema = { id: { type: 'integer', primaryKey: true }, name: { type: 'string' } };
      const fmt = new JSQLFormat(file);
      fmt.writeTable('t', schema, [{ id: 1, name: 'a' }, { id: 2, name: 'b' }], 'id');
      fmt._close();

      const fmt2 = new JSQLFormat(file);
      const r1 = fmt2.findRow('t', 1);
      const r2 = fmt2.findRow('t', 2);
      assert.deepStrictEqual(r1, { id: 1, name: 'a' });
      assert.deepStrictEqual(r2, { id: 2, name: 'b' });
      assert.strictEqual(fmt2.findRow('t', 99), null);
      fmt2._close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // A23-S16-12：toSQL 未知操作符/非法 $between 抛受控错误，不产出不可执行 SQL。
  await t('A23-S16-12 toSQL 未知操作符与非法 between 报错', async () => {
    const { db, t } = await freshTable(null, [{ id: 1, age: 20 }]);
    let err1 = null;
    try { t.where({ age: { $gtx: 3 } }).toSQL(); } catch (e) { err1 = e; }
    assert.ok(err1 && err1.code !== undefined);
    assert.notStrictEqual(err1 instanceof TypeError, true);

    let err2 = null;
    try { t.where({ age: { $between: 5 } }).toSQL(); } catch (e) { err2 = e; }
    assert.ok(err2 && err2.code !== undefined);

    const sql = t.where({ age: { $between: [10, 30] } }).toSQL();
    assert.match(sql, /age BETWEEN 10 AND 30/);
    db.close();
  });

  // A23-S16-13：toSQL 的 $regex 保留标志（大小写不敏感映射到 COLLATE）。
  await t('A23-S16-13 toSQL 正则保留标志', async () => {
    const { db, t } = await freshTable(null, [{ id: 1, name: 'A' }]);
    const sql = t.where({ name: { $regex: /^A/i } }).toSQL();
    assert.match(sql, /REGEXP '\^A'/);
    assert.match(sql, /COLLATE/i);
    assert.match(sql, /flags:i/);
    db.close();
  });

  // A23-S16-15：Query 内部持有条件对象副本，链式 where 不改写调用方对象。
  await t('A23-S16-15 条件对象引用不被改写', async () => {
    const { db, t } = await freshTable(null, [{ id: 1, name: 'x' }]);
    const shared = { age: 1 };
    t.where(shared).where({ name: 'x' });
    assert.deepStrictEqual(shared, { age: 1 });
    // 顺带：null/undefined 条件归一为空条件，不抛裸 TypeError
    assert.strictEqual(t.where(null).get().length, 1);
    assert.strictEqual(t.where(undefined).get().length, 1);
    db.close();
  });

  // A23-S16-16：toSQL 投影包含 CASE 别名与窗口列，不退化 SELECT *。
  await t('A23-S16-16 toSQL 渲染 CASE 别名与窗口列', async () => {
    const { db, t } = await freshTable(null, [{ id: 1, v: 10 }]);
    const sqlCase = t.where({}).case([{ when: { v: { $gt: 1 } }, then: 'x' }], 'd').as('cls').toSQL();
    assert.match(sqlCase, /cls/);
    assert.doesNotMatch(sqlCase, /SELECT \*/);
    const sqlWindow = t.where({}).window('rank', 'v', 'id').toSQL();
    assert.match(sqlWindow, /_rank/);
    assert.doesNotMatch(sqlWindow, /SELECT \*/);
    db.close();
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
