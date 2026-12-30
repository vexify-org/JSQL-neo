/* audit20 S3 — SQL 函数 / 表达式 / 类型 回归测试（A20-S3-01 .. 14）
 *
 * S3-01 (P2) JSON_MERGE_PRESERVE / JSON_MERGE 同名键标量被后者覆盖，未按
 *   PRESERVE 语义合并为数组。
 * S3-02 (P2) JSON_SET / JSON_INSERT 新建数组路径 `$.arr[0]` 被静默丢弃。
 * S3-03 (P2) DAYOFYEAR / DATE_FORMAT('%j') / EXTRACT(DAYOFYEAR) 对带时间分量的
 *   datetime 用 epoch ms 取整，中午后日序 +1。
 * S3-04 (P3) EXPORT_SET 省略 number_of_bits 时默认 64 位，MySQL 默认 11 位。
 * S3-05 (P3) FROM_UNIXTIME 越界时间戳产出 NaN-NaN-NaN 串，未返回 NULL。
 * S3-06 (P3) PERIOD_ADD 两位年份 YYMM 按 2000+ 映射并输出六位，丢失 YYMM 口径。
 * S3-07 (P3) CAST(非零数字串) AS BOOLEAN 返回 0，应为 1。
 * S3-08 (P3) JSON_OBJECT 参数个数为奇数时静默丢弃末位对，未按 MySQL 报错。
 * S3-09 (P3) JSON_SEARCH 模式名大小写敏感，传 'ONE' 被当成 'all'。
 * S3-10 (P3) INET_ATON 拒绝三段式地址 a.b.c。
 * S3-11 (P3) PERIOD_DIFF 拒绝四位 YYMM。
 * S3-12 (P3) TO_DAYS 数值参数按 Unix 秒/epoch 解释，应为 YYMMDD 日期号。
 * S3-13 (P3) CAST(... AS DECIMAL(p,s)) 声明的精度 p 未生效，超精度整数位透出。
 * S3-14 (P3) JSON 文本内 \uXXXX 转义被 SQL 字面量词法吞掉反斜杠。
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

(async () => {
  await t('A20-S3-01 JSON_MERGE_PRESERVE 同名键标量合并为数组', async () => {
    assert.deepStrictEqual(
      await one(`SELECT JSON_MERGE_PRESERVE('{"a":1,"b":2}','{"b":3,"c":4}')`),
      { a: 1, b: [2, 3], c: 4 });
    assert.deepStrictEqual(
      await one(`SELECT JSON_MERGE('{"a":1}','{"a":4}')`),
      { a: [1, 4] });
  });

  await t('A20-S3-02 JSON_SET / JSON_INSERT 新建数组路径 $.arr[0]', async () => {
    assert.deepStrictEqual(
      await one(`SELECT JSON_SET('{"a":1}','$.arr[0]',10)`),
      { a: 1, arr: [10] });
    assert.deepStrictEqual(
      await one(`SELECT JSON_INSERT('{"a":1}','$.arr[0]',10)`),
      { a: 1, arr: [10] });
    // 对照：对象中间层创建行为不回归
    assert.deepStrictEqual(
      await one(`SELECT JSON_SET('{"a":1}','$.obj.b',9)`),
      { a: 1, obj: { b: 9 } });
  });

  await t('A20-S3-03 DAYOFYEAR / %j / EXTRACT 忽略时间分量', async () => {
    assert.strictEqual(await one(`SELECT DAYOFYEAR('2026-03-15 13:45:30')`), 74);
    assert.strictEqual(await one(`SELECT DATE_FORMAT('2026-03-15 13:45:30','%j')`), '074');
    assert.strictEqual(await one(`SELECT DAYOFYEAR('2026-03-15 06:00:00')`), 74);
    // 既有纯日期口径不回归
    assert.strictEqual(await one(`SELECT EXTRACT(DAYOFYEAR FROM '2020-03-05')`), 65);
  });

  await t('A20-S3-04 EXPORT_SET 省略位数默认 11 位', async () => {
    const v = await one(`SELECT EXPORT_SET(5,'Y','N')`);
    assert.strictEqual(String(v).split(',').length, 11);
    assert.strictEqual(v, 'Y,N,Y,N,N,N,N,N,N,N,N');
  });

  await t('A20-S3-05 FROM_UNIXTIME 越界时间戳返回 NULL', async () => {
    assert.strictEqual(await one(`SELECT FROM_UNIXTIME(18446744073709551615)`), null);
  });

  await t('A20-S3-06 PERIOD_ADD 两位年份按 YYMM 口径', async () => {
    assert.strictEqual(await one(`SELECT PERIOD_ADD(7001,6)`), 7007);
    // 四位年份输入仍回四位 YYYYMM（既有口径不回归）
    assert.strictEqual(await one(`SELECT PERIOD_ADD(202601,3)`), 202604);
  });

  await t('A20-S3-07 CAST 非零数字串 AS BOOLEAN 为 1', async () => {
    assert.strictEqual(await one(`SELECT CAST('2' AS BOOLEAN)`), 1);
    assert.strictEqual(await one(`SELECT CAST('0' AS BOOLEAN)`), 0);
    assert.strictEqual(await one(`SELECT CAST('true' AS BOOLEAN)`), 1);
  });

  await t('A20-S3-08 JSON_OBJECT 奇数参数报错', async () => {
    await assert.rejects(() => one(`SELECT JSON_OBJECT('a',1,'b')`), /JSON_OBJECT|argument/i);
  });

  await t('A20-S3-09 JSON_SEARCH 模式名大小写不敏感', async () => {
    assert.strictEqual(
      await one(`SELECT JSON_SEARCH('{"a":"x","b":"x"}','ONE','x')`), '$.a');
    assert.strictEqual(
      await one(`SELECT JSON_SEARCH('{"a":"x","b":"x"}','one','x')`), '$.a');
  });

  await t('A20-S3-10 INET_ATON 接受三段式地址', async () => {
    assert.strictEqual(await one(`SELECT INET_ATON('10.0.1')`), 655361);
    // 四段式既有口径不回归
    assert.strictEqual(await one(`SELECT INET_ATON('127.0.0.1')`), 2130706433);
  });

  await t('A20-S3-11 PERIOD_DIFF 接受四位 YYMM', async () => {
    assert.strictEqual(await one(`SELECT PERIOD_DIFF(7003,7001)`), 2);
    assert.strictEqual(await one(`SELECT PERIOD_DIFF(202403,202401)`), 2);
  });

  await t('A20-S3-12 TO_DAYS 数值参数按 YYMMDD 日期号解释', async () => {
    assert.strictEqual(await one(`SELECT TO_DAYS(950501)`), 728779);
    assert.strictEqual(await one(`SELECT TO_DAYS('1995-05-01')`), 728779);
    assert.strictEqual(await one(`SELECT TO_DAYS('bad')`), null);
  });

  await t('A20-S3-13 CAST DECIMAL(p,s) 精度 p 约束整数位', async () => {
    const v = await one(`SELECT CAST('99999' AS DECIMAL(5,2))`);
    assert.notStrictEqual(String(v), '99999');
    assert.strictEqual(Number(v), 999.99);
    // 精度内的值与标度舍入不回归
    assert.strictEqual(await one(`SELECT CAST('123456.78' AS DECIMAL(10,2))`), 123456.78);
    assert.strictEqual(await one(`SELECT CAST(123.456 AS DECIMAL(10,2))`), 123.46);
  });

  await t('A20-S3-14 JSON 文本 \\uXXXX 转义正确解码', async () => {
    assert.strictEqual(await one(`SELECT JSON_UNQUOTE('"\\u4e2d"')`), '中');
    // JSON_EXTRACT 字符串值按引擎约定回 JSON 文本（带引号），内层为解码后的 b。
    assert.strictEqual(
      await one(`SELECT JSON_EXTRACT('{"k":"a\\u0062"}','$.k')`), '"ab"');
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error('FATAL', e); process.exit(1); });
