/* audit21 S3 — SQL 函数 / 表达式 / 类型 回归测试（A21-S3-01 .. 15）
 *
 * S3-01 (P2) JSON_REMOVE 点号数字下标（$.1）在数组上 delete 字符串键留下 null 空洞。
 * S3-02 (P2) JSON_ARRAY_INSERT 点号下标（$.1）被 jsonPathParent 恒当字符串键，静默跳过。
 * S3-03 (P3) JSON_ARRAY_APPEND 缺失路径把 undefined 包成首元素，序列化成 [null, v]。
 * S3-04 (P3) JSON_CONTAINS 容器为数组时对象候选直接判 0，未遍历元素递归比较。
 * S3-05 (P3) JSON_OVERLAPS 数组 ↔ 标量漏判，数组包含标量应算重叠。
 * S3-06 (P3) ASCII() 返回码点 / 高代理项而非 UTF-8 首字节。
 * S3-07 (P3) CHAR() 增补平面码点经 fromCharCode 产出孤立代理项。
 * S3-08 (P3) MAKE_SET 第 32 位被 32 位有符号移位截断。
 * S3-09 (P3) STR_TO_DATE 缺 %W/%a/%f/%r/%T 说明符。
 * S3-10 (P3) JSON_ARRAYAGG 内部 ORDER BY 被忽略。
 * S3-11 (P3) 非严格日期部件函数对非法日历日溢出滚动（应返回 NULL）。
 * S3-12 (P3) 公元 1–99 年世纪映射错误且年份未补零。
 * S3-13 (P3) WEEK(date, mode) mode 4/5 被错按 mode 0 周日编号。
 * S3-14 (P3) UTC_TIMESTAMP() 串尾硬拼字面量 " UTC"。
 * S3-15 (P3) REGEXP_LIKE / REGEXP_REPLACE / REGEXP_SUBSTR 未实现（1305）。
 */
const assert = require('assert');
const { Database, executeSQL } = require('../index.js');

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`ok - ${name}`); }
  catch (e) { failed++; console.error(`not ok - ${name}\n  ${(e && e.stack) || e}`); }
}

async function one(sql) {
  const db = new Database(':memory:');
  try {
    const r = await executeSQL(db, sql, { safety: false });
    return r.rows[0][0];
  } finally { db.close && db.close(); }
}

async function oneRow(sql) {
  const db = new Database(':memory:');
  try {
    const r = await executeSQL(db, sql, { safety: false });
    return r.rows[0];
  } finally { db.close && db.close(); }
}

async function withTable(rows, sql) {
  const db = new Database(':memory:');
  try {
    await executeSQL(db, 'CREATE TABLE t (v INT)', { safety: false });
    for (const v of rows) await executeSQL(db, `INSERT INTO t VALUES (${v})`, { safety: false });
    const r = await executeSQL(db, sql, { safety: false });
    return r.rows[0][0];
  } finally { db.close && db.close(); }
}

(async () => {
  await t('A21-S3-01 JSON_REMOVE 点号数字下标 splice 不留空洞', async () => {
    assert.deepStrictEqual(
      await one(`SELECT JSON_REMOVE('[1,2,3]', '$.1')`), [1, 3]);
    // 括号下标既有口径不回归
    assert.deepStrictEqual(
      await one(`SELECT JSON_REMOVE('[1,2,3]', '$[1]')`), [1, 3]);
    // MySQL 口径：路径从左到右在当前文档上求值；越界下标静默忽略
    assert.deepStrictEqual(
      await one(`SELECT JSON_REMOVE('[1,2,3]', '$.0', '$.2')`), [2, 3]);
  });

  await t('A21-S3-02 JSON_ARRAY_INSERT 点号下标可定位数组位置', async () => {
    assert.deepStrictEqual(
      await one(`SELECT JSON_ARRAY_INSERT('[1,3]', '$.1', 2)`), [1, 2, 3]);
    assert.deepStrictEqual(
      await one(`SELECT JSON_ARRAY_INSERT('[1,3]', '$[1]', 2)`), [1, 2, 3]);
  });

  await t('A21-S3-03 JSON_ARRAY_APPEND 缺失路径新建空数组', async () => {
    assert.deepStrictEqual(
      await one(`SELECT JSON_ARRAY_APPEND('{"a":1}', '$.z', 2)`),
      { a: 1, z: [2] });
  });

  await t('A21-S3-04 JSON_CONTAINS 数组容器内递归匹配对象候选', async () => {
    assert.strictEqual(
      await one(`SELECT JSON_CONTAINS('[{"a":1}]', '{"a":1}')`), 1);
    // 类型敏感既有口径不回归：数组容器不包含标量对象以外的误配
    assert.strictEqual(
      await one(`SELECT JSON_CONTAINS('[{"a":1}]', '{"a":2}')`), 0);
  });

  await t('A21-S3-05 JSON_OVERLAPS 数组 ↔ 标量判定', async () => {
    assert.strictEqual(await one(`SELECT JSON_OVERLAPS('[1,2]', 2)`), 1);
    assert.strictEqual(await one(`SELECT JSON_OVERLAPS('[1,2]', 3)`), 0);
    // 反向：标量 ↔ 数组
    assert.strictEqual(await one(`SELECT JSON_OVERLAPS(2, '[1,2]')`), 1);
  });

  await t('A21-S3-06 ASCII() 返回 UTF-8 首字节', async () => {
    const row = await oneRow(`SELECT ASCII('中'), ASCII('🚀'), ASCII('é'), ORD('中')`);
    assert.deepStrictEqual(row, [228, 240, 195, 20013]);
  });

  await t('A21-S3-07 CHAR() 增补平面码点正确成串', async () => {
    assert.strictEqual(await one(`SELECT CHAR(128075)`), String.fromCodePoint(128075));
    // BMP 既有口径不回归
    assert.strictEqual(await one(`SELECT CHAR(256)`), String.fromCodePoint(256));
  });

  await t('A21-S3-08 MAKE_SET 第 32 位按无符号 BigInt 选取', async () => {
    const args = Array.from({ length: 32 }, (_, i) => `'a${i + 1}'`).join(',');
    assert.strictEqual(
      await one(`SELECT MAKE_SET(2147483648, ${args})`), 'a32');
    // 低比特既有口径不回归
    assert.strictEqual(
      await one(`SELECT MAKE_SET(5, 'a', 'b', 'c')`), 'a,c');
  });

  await t('A21-S3-09 STR_TO_DATE 识别 %W/%a/%f/%r/%T', async () => {
    for (const sql of [
      `SELECT STR_TO_DATE('Monday', '%W')`,
      `SELECT STR_TO_DATE('Mon', '%a')`,
      `SELECT STR_TO_DATE('2024-02-29 10:11:12.345678', '%Y-%m-%d %H:%i:%s.%f')`,
      `SELECT STR_TO_DATE('01:05:09 PM', '%r')`,
      `SELECT STR_TO_DATE('13:05:09', '%T')`,
    ]) {
      assert.notStrictEqual(await one(sql), null, sql);
    }
    // 既有合法日期解析不回归
    assert.strictEqual(
      await one(`SELECT STR_TO_DATE('2024-02-29', '%Y-%m-%d')`), '2024-02-29');
    // %r 含上下午，%T 为 24 小时制，应回带时间分量
    assert.strictEqual(
      await one(`SELECT STR_TO_DATE('01:05:09 PM', '%r')`), '1970-01-01 13:05:09');
    assert.strictEqual(
      await one(`SELECT STR_TO_DATE('13:05:09', '%T')`), '1970-01-01 13:05:09');
  });

  await t('A21-S3-10 JSON_ARRAYAGG 内部 ORDER BY 生效', async () => {
    assert.deepStrictEqual(
      await withTable([3, 1, 2, 5], 'SELECT JSON_ARRAYAGG(v ORDER BY v DESC) FROM t'),
      [5, 3, 2, 1]);
    assert.strictEqual(
      await withTable([3, 1, 2, 5], 'SELECT GROUP_CONCAT(v ORDER BY v DESC) FROM t'),
      '5,3,2,1');
  });

  await t('A21-S3-11 非法日历日部件函数返回 NULL', async () => {
    for (const sql of [
      `SELECT TIMESTAMP('2023-02-30')`,
      `SELECT YEAR('2024-02-30')`,
      `SELECT HOUR('2024-02-30 10:00:00')`,
      `SELECT DAYNAME('2023-02-30')`,
      `SELECT DAYOFWEEK('2023-02-30')`,
      `SELECT WEEKDAY('2023-02-30')`,
      `SELECT DAYOFYEAR('2023-02-30')`,
      `SELECT DATE_ADD('2023-02-30', INTERVAL 1 DAY)`,
    ]) {
      assert.strictEqual(await one(sql), null, sql);
    }
    // 合法日期与纯时间兜底不回归
    assert.strictEqual(await one(`SELECT YEAR('2024-02-29')`), 2024);
    assert.strictEqual(await one(`SELECT HOUR('10:20:30')`), 10);
  });

  await t('A21-S3-12 公元早年份映射与补零', async () => {
    assert.strictEqual(await one(`SELECT MAKEDATE(1, 1)`), '0001-01-01');
    assert.strictEqual(await one(`SELECT MAKEDATE(99, 1)`), '0099-01-01');
    assert.strictEqual(await one(`SELECT FROM_DAYS(366)`), '0001-01-01');
    // 1970 epoch 既有口径不回归
    assert.strictEqual(await one(`SELECT FROM_DAYS(719528)`), '1970-01-01');
  });

  await t('A21-S3-13 WEEK 各 mode 周编号（2024-01-01 周一）', async () => {
    const expected = { 0: 0, 1: 1, 2: 0, 3: 1, 4: 1, 5: 1, 6: 0, 7: 0 };
    for (const m of [0, 1, 2, 3, 4, 5, 6, 7]) {
      assert.strictEqual(
        await one(`SELECT WEEK('2024-01-01', ${m})`), expected[m], `mode ${m}`);
    }
  });

  await t('A21-S3-14 UTC_TIMESTAMP 不带 " UTC" 后缀', async () => {
    const v = await one(`SELECT UTC_TIMESTAMP()`);
    assert.ok(typeof v === 'string', JSON.stringify(v));
    assert.ok(!/ UTC$/.test(v), JSON.stringify(v));
    assert.match(v, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  });

  await t('A21-S3-15 REGEXP 标量函数可用', async () => {
    assert.strictEqual(await one(`SELECT REGEXP_LIKE('hello', 'ell')`), 1);
    assert.strictEqual(await one(`SELECT REGEXP_LIKE('hello', 'xyz')`), 0);
    assert.strictEqual(await one(`SELECT REGEXP_REPLACE('hello', 'l', 'L')`), 'heLLo');
    assert.strictEqual(await one(`SELECT REGEXP_SUBSTR('hello', 'l+')`), 'll');
    // 非法模式归一 1139，不再是 1305 未实现
    await assert.rejects(
      () => one(`SELECT REGEXP_LIKE('a', '(')`),
      e => e.code === 'ER_REGEXP_ERROR' && e.errno === 1139);
    // RLIKE 运算符既有路径不回归
    assert.strictEqual(await one(`SELECT 'hello' REGEXP 'ell'`), 1);
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error('FATAL', e); process.exit(1); });
