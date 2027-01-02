/* audit23 S3 — SQL 函数 / 表达式 / 类型 回归测试（A23-S3-01 .. 16）
 *
 * S3-01 (P2) CAST(datetime 串 AS TIME) 返回 NULL，未提取时间部分。
 * S3-02 (P2) 负 TIME 字面量的负号在 CAST(... AS TIME) 中被丢弃。
 * S3-03 (P3) NOW/CURTIME/UTC_TIME/UTC_TIMESTAMP/CURRENT_TIMESTAMP/LOCALTIME/
 *            LOCALTIMESTAMP/SYSDATE 的 fsp 精度参被忽略。
 * S3-04 (P3) DATE_PART 在纯 TIME 源上编造幻影年/月/日分量。
 * S3-05 (P3) JSON_MERGE_PATCH(doc, 'null') 的 JSON null 文档被 filter 丢弃。
 * S3-06 (P3) JSON_CONTAINS_PATH 非法 mode 被静默按 'one' 处理。
 * S3-07 (P2) TIMESTAMP(expr1, expr2) 覆盖而非相加。
 * S3-08 (P3) EXTRACT 不识别 DAY_OF_WEEK / DAY_OF_YEAR 别名。
 * S3-09 (P3) 纯时间解析拒绝小时 > 23 的合法时长 TIME。
 * S3-10 (P3) JSON_OBJECT 的 NULL key 被转成空串键。
 * S3-11 (P3) DATE_ADD/DATE_SUB 不识别复合 INTERVAL 单位。
 * S3-12 (P3) MD5 标量函数未实现（1305）。
 * S3-13 (P3) SHA1 标量函数未实现（1305）。
 * S3-14 (P3) SHA2 标量函数未实现（1305）。
 * S3-15 (P3) TIMESTAMPADD 标量函数未实现（1305）。
 * S3-16 (P3) JSON_VALUE 标量函数未实现（1305）。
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
  await t('A23-S3-01 CAST(datetime 串 AS TIME) 提取时间部分', async () => {
    assert.strictEqual(
      await one("SELECT CAST('2026-05-15 10:20:30' AS TIME)"), '10:20:30');
  });

  await t('A23-S3-02 负 TIME 字面量负号保留', async () => {
    assert.strictEqual(
      await one("SELECT CAST('-10:20:30' AS TIME)"), '-10:20:30');
  });

  await t('A23-S3-03 时间戳/时间函数 fsp 精度参生效', async () => {
    const cases = [
      'SELECT NOW(3)',
      'SELECT CURTIME(3)',
      'SELECT UTC_TIME(3)',
      'SELECT UTC_TIMESTAMP(3)',
      'SELECT CURRENT_TIMESTAMP(3)',
      'SELECT LOCALTIME(3)',
      'SELECT LOCALTIMESTAMP(3)',
      'SELECT SYSDATE(3)',
    ];
    for (const sql of cases) {
      const v = String(await one(sql));
      assert.match(v, /\.\d{3}( UTC)?$/, `${sql} 应带 3 位小数秒，实际 ${v}`);
    }
    // 无精度参 / 0 仍回退整秒
    assert.doesNotMatch(String(await one('SELECT NOW()')), /\./);
    assert.doesNotMatch(String(await one('SELECT CURTIME(0)')), /\./);
  });

  await t('A23-S3-04 DATE_PART 纯 TIME 源不编造年/月/日幻影分量', async () => {
    assert.strictEqual(await one("SELECT DATE_PART('year',  '10:30:45')"), null);
    assert.strictEqual(await one("SELECT DATE_PART('month', '10:30:45')"), null);
    assert.strictEqual(await one("SELECT DATE_PART('day',    '10:30:45')"), null);
    assert.strictEqual(await one("SELECT DATE_PART('hour',   '10:30:45')"), 10);
  });

  await t('A23-S3-05 JSON_MERGE_PATCH 遇 JSON null 文档返回 SQL NULL', async () => {
    assert.strictEqual(
      await one("SELECT JSON_MERGE_PATCH('{\"a\":1}', 'null')"), null);
    // 成员值为 JSON null 仍是删除该成员（既有口径不回归）
    assert.deepStrictEqual(
      await one("SELECT JSON_MERGE_PATCH('{\"a\":1,\"b\":2}', '{\"a\":null}')"),
      { b: 2 });
  });

  await t('A23-S3-06 JSON_CONTAINS_PATH 非法 mode 报错', async () => {
    await assert.rejects(
      () => one("SELECT JSON_CONTAINS_PATH('{\"a\":1}', 'bogus', '$.a')"),
      /mode|one|all/i);
    // 合法 one / all 不回归
    assert.strictEqual(
      await one("SELECT JSON_CONTAINS_PATH('{\"a\":1}', 'one', '$.a')"), 1);
    assert.strictEqual(
      await one("SELECT JSON_CONTAINS_PATH('{\"a\":1}', 'all', '$.a', '$.b')"), 0);
  });

  await t('A23-S3-07 TIMESTAMP(expr1, expr2) 把 expr2 时间加到 expr1 上', async () => {
    assert.strictEqual(
      await one("SELECT TIMESTAMP('2026-05-15 10:20:30', '11:00:00')"),
      '2026-05-15 21:20:30');
  });

  await t('A23-S3-08 EXTRACT 识别 DAY_OF_WEEK / DAY_OF_YEAR 别名', async () => {
    assert.strictEqual(
      await one("SELECT EXTRACT(DAY_OF_WEEK FROM '2026-05-15')"), 6);
    assert.strictEqual(
      await one("SELECT EXTRACT(DAY_OF_YEAR FROM '2026-05-15')"), 135);
    // 既有写法不回归
    assert.strictEqual(
      await one("SELECT EXTRACT(DAYOFWEEK FROM '2026-05-15')"), 6);
    assert.strictEqual(
      await one("SELECT EXTRACT(DAYOFYEAR FROM '2026-05-15')"), 135);
  });

  await t('A23-S3-09 小时 > 23 的合法时长 TIME 可解析', async () => {
    assert.strictEqual(
      await one("SELECT CAST('838:59:59' AS TIME)"), '838:59:59');
  });

  await t('A23-S3-10 JSON_OBJECT NULL key 报错', async () => {
    await assert.rejects(
      () => one('SELECT JSON_OBJECT(NULL, 1)'),
      /key name|NULL/i);
  });

  await t('A23-S3-11 DATE_ADD 识别复合 INTERVAL 单位', async () => {
    assert.strictEqual(
      await one("SELECT DATE_ADD('2026-05-15', INTERVAL '1-2' YEAR_MONTH)"),
      '2027-07-15');
    assert.strictEqual(
      await one("SELECT DATE_ADD('2026-05-15', INTERVAL '10:30' HOUR_MINUTE)"),
      '2026-05-15 10:30:00');
    assert.strictEqual(
      await one("SELECT DATE_ADD('2026-05-15', INTERVAL '1 12' DAY_HOUR)"),
      '2026-05-16 12:00:00');
  });

  await t('A23-S3-12 MD5 标量函数', async () => {
    assert.strictEqual(await one("SELECT MD5('abc')"),
      '900150983cd24fb0d6963f7d28e17f72');
    assert.strictEqual(await one('SELECT MD5(NULL)'), null);
  });

  await t('A23-S3-13 SHA1 标量函数', async () => {
    assert.strictEqual(await one("SELECT SHA1('abc')"),
      'a9993e364706816aba3e25717850c26c9cd0d89d');
  });

  await t('A23-S3-14 SHA2 标量函数', async () => {
    assert.strictEqual(await one("SELECT SHA2('abc', 256)"),
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    assert.strictEqual(await one("SELECT SHA2('abc', 0)"),
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    assert.strictEqual(await one("SELECT SHA2('abc', 1)"), null);
  });

  await t('A23-S3-15 TIMESTAMPADD 标量函数', async () => {
    assert.strictEqual(
      await one("SELECT TIMESTAMPADD(DAY, 3, '2026-01-01')"), '2026-01-04');
    assert.strictEqual(
      await one("SELECT TIMESTAMPADD(HOUR, 2, '2026-01-01 00:00:00')"),
      '2026-01-01 02:00:00');
  });

  await t('A23-S3-16 JSON_VALUE 标量函数', async () => {
    assert.strictEqual(
      await one("SELECT JSON_VALUE('{\"a\":\"x\"}', '$.a')"), 'x');
    assert.strictEqual(
      await one("SELECT JSON_VALUE('{\"a\":1}', '$.b')"), null);
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error('FATAL', e); process.exit(1); });
