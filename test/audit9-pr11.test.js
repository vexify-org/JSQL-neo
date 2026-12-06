/*
 * audit9 pr11 回归测试：SQL 标量语义（datetime / JSON）
 *   node test/audit9-pr11.test.js
 * 承载缺陷：A9-A#3 NULLIF 布尔归一；A9-A#4 JSON_LENGTH 标量长度；
 *           A9-A#5 EXTRACT 纯时间串幻影分量；A9-A#6 JSON_EXTRACT 多路径；
 *           A9-A#7 DATE_PART 纯时间串兜底。
 * 全部走公共 API（JSQL memory 模式 + db.query）断言外部可观测结果。
 */
const assert = require('assert');
const jsql = require('../index.js');

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`ok - ${name}`); }
  catch (e) { failed++; console.error(`not ok - ${name}\n  ${e && e.message}`); }
}

async function query(sql) {
  const db = new jsql.JSQL({ mode: 'memory' });
  await db.start();
  try { return await db.query(sql); }
  finally { await db.stop(); }
}

(async () => {
  // A9-A#3：NULLIF 需把 TRUE 归一为 1、FALSE 归一为 0，三对相等均应返回 NULL
  await t('audit9 A9-A#3 NULLIF(TRUE,1)/NULLIF(FALSE,0)/NULLIF(1,TRUE) 判定相等返回 NULL', async () => {
    const r = await query("SELECT NULLIF(TRUE,1) AS a, NULLIF(FALSE,0) AS b, NULLIF(1,TRUE) AS c");
    const row = r.rows[0];
    assert.strictEqual(row[0], null, 'TRUE 与 1 相等，应返回 NULL');
    assert.strictEqual(row[1], null, 'FALSE 与 0 相等，应返回 NULL');
    assert.strictEqual(row[2], null, '1 与 TRUE 相等，应返回 NULL');
  });

  await t('audit9 A9-A#3 NULLIF 不等值时仍返回原值（TRUE=1 而 FALSE=0 不与之相等）', async () => {
    const r = await query("SELECT NULLIF(TRUE,0) AS a, NULLIF(FALSE,1) AS b, NULLIF(1,2) AS c");
    const row = r.rows[0];
    assert.notStrictEqual(row[0], null, 'TRUE(1) 与 0 不等，应返回原值');
    assert.notStrictEqual(row[1], null, 'FALSE(0) 与 1 不等，应返回原值');
    assert.strictEqual(row[2], 1, '1 与 2 不等，应返回 1');
  });

  // A9-A#4：JSON 标量（字符串/数字/布尔/null）的 JSON_LENGTH 恒为 1
  await t('audit9 A9-A#4 JSON_LENGTH 顶层 JSON 标量字符串返回 1（非字符长度）', async () => {
    const r = await query("SELECT JSON_LENGTH('\"abc\"') AS a, JSON_LENGTH('\"123\"') AS b, JSON_LENGTH('\"x\"') AS c");
    const row = r.rows[0];
    assert.strictEqual(row[0], 1, '"abc" 是字符串标量，长度应为 1');
    assert.strictEqual(row[1], 1, '"123" 是字符串标量，长度应为 1');
    assert.strictEqual(row[2], 1, '"x" 是字符串标量，长度应为 1');
  });

  await t('audit9 A9-A#4 JSON_LENGTH 数组按元素数、对象按键数保持不变', async () => {
    const r = await query("SELECT JSON_LENGTH('[1,2,3]') AS a, JSON_LENGTH('{\"a\":1,\"b\":2}') AS b");
    const row = r.rows[0];
    assert.strictEqual(row[0], 3, '数组长度应为元素数 3');
    assert.strictEqual(row[1], 2, '对象长度应为键数 2');
  });

  // A9-A#5：纯 TIME 串不含年/月/日，EXTRACT 日期部件应返回 NULL，不得取 1970-01-01 幻影分量
  await t('audit9 A9-A#5 EXTRACT(YEAR/MONTH/DAY FROM 纯时间串) 返回 NULL，不编造 1970-01-01', async () => {
    const r = await query("SELECT EXTRACT(YEAR FROM '10:20:30') AS a, EXTRACT(MONTH FROM '10:20:30') AS b, EXTRACT(DAY FROM '10:20:30') AS c");
    const row = r.rows[0];
    assert.strictEqual(row[0], null, '纯时间串无 YEAR，应返回 NULL');
    assert.strictEqual(row[1], null, '纯时间串无 MONTH，应返回 NULL');
    assert.strictEqual(row[2], null, '纯时间串无 DAY，应返回 NULL');
  });

  await t('audit9 A9-A#5 EXTRACT(HOUR FROM 纯时间串) 仍取时间分量 10', async () => {
    const r = await query("SELECT EXTRACT(HOUR FROM '10:20:30') AS h, EXTRACT(MINUTE FROM '10:20:30') AS m, EXTRACT(SECOND FROM '10:20:30') AS s");
    const row = r.rows[0];
    assert.strictEqual(row[0], 10);
    assert.strictEqual(row[1], 20);
    assert.strictEqual(row[2], 30);
  });

  // A9-A#6：JSON_EXTRACT 传多条路径时按路径顺序打包成 JSON 数组
  await t('audit9 A9-A#6 JSON_EXTRACT 多路径结果打包为 [1,2]', async () => {
    const r = await query("SELECT JSON_EXTRACT('{\"a\":1,\"b\":2}', '$.a', '$.b') AS v");
    const row = r.rows[0];
    assert.deepStrictEqual(row[0], [1, 2], '多路径应按序组成数组 [1,2]');
  });

  await t('audit9 A9-A#6 JSON_EXTRACT 单路径仍返回标量值', async () => {
    const r = await query("SELECT JSON_EXTRACT('{\"a\":1,\"b\":2}', '$.a') AS v");
    assert.strictEqual(r.rows[0][0], 1);
  });

  // A9-A#7：DATE_PART 与 EXTRACT 等价，纯时间串应能解析出 hour/minute/second
  await t('audit9 A9-A#7 DATE_PART(\'hour\', 纯时间串) 返回 10，与 EXTRACT(HOUR...) 一致', async () => {
    const r = await query("SELECT DATE_PART('hour','10:20:30') AS a, EXTRACT(HOUR FROM '10:20:30') AS b, DATE_PART('minute','10:20:30') AS c");
    const row = r.rows[0];
    assert.strictEqual(row[0], 10, "DATE_PART('hour', time) 应为 10");
    assert.strictEqual(row[1], 10, 'EXTRACT(HOUR FROM time) 应为 10');
    assert.strictEqual(row[2], 20, "DATE_PART('minute', time) 应为 20");
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
})();
