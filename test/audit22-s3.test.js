/* audit22 S3 — SQL 函数 / 表达式 / 字面量 回归测试（A22-S3-01 .. 15）
 *
 * 仅用 Node 内置模块 + 仓库源码；不依赖驱动 NODE_PATH。
 * 运行：node test/audit22-s3.test.js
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
  // A22-S3-01：0x 前缀十六进制字面量与 X'' 同为二进制串（MySQL 口径），不是十进制整数。
  await t('A22-S3-01 0x 十六进制字面量按二进制串返回', async () => {
    assert.strictEqual(await one('SELECT 0x4142'), 'AB');
    assert.strictEqual(await one('SELECT LENGTH(0x4142)'), 2);
    assert.strictEqual(await one("SELECT CONCAT(0x4142, 'c')"), 'ABc');
  });

  // A22-S3-02：标准 Soundex 中 H/W 不隔断相邻同码，Ashcroft/Ashcraft 均为 A261。
  await t('A22-S3-02 SOUNDEX H/W 不隔断相邻同码', async () => {
    assert.strictEqual(await one("SELECT SOUNDEX('Ashcroft')"), 'A261');
    assert.strictEqual(await one("SELECT SOUNDEX('Ashcraft')"), 'A261');
    assert.strictEqual(await one("SELECT SOUNDEX('Gutierrez')"), 'G362');
    assert.strictEqual(await one("SELECT SOUNDEX('Hello')"), 'H400');
  });

  // A22-S3-03：位串字面量 b'1010' 被识别为二进制串（等价 UNHEX('0A')）。
  await t('A22-S3-03 b\'1010\' 位串字面量可解析', async () => {
    assert.strictEqual(await one("SELECT HEX(b'1010')"), '0A');
    assert.strictEqual(await one("SELECT HEX(b'1100001')"), '61');
  });

  // A22-S3-04：字符集引入符 _utf8 'abc' 不报错，正常返回字符串。
  await t('A22-S3-04 _charset 引入符可解析', async () => {
    assert.strictEqual(await one("SELECT _utf8 'abc'"), 'abc');
    assert.strictEqual(await one("SELECT _utf8'abc'"), 'abc');
  });

  // A22-S3-05：TIME() 接受纯 TIME 串（与 HOUR/MINUTE/SECOND 同口径兜底）。
  await t('A22-S3-05 TIME() 解析纯时间串', async () => {
    assert.strictEqual(await one("SELECT TIME('10:30:45')"), '10:30:45');
    assert.strictEqual(await one("SELECT TIME('2026-05-15 10:30:45')"), '10:30:45');
  });

  // A22-S3-06：MAKETIME 校验取值域（分/秒 0..59，小时 0..838），越界返回 NULL。
  await t('A22-S3-06 MAKETIME 非法参数返回 NULL', async () => {
    assert.strictEqual(await one('SELECT MAKETIME(10, -30, 45)'), null);
    assert.strictEqual(await one('SELECT MAKETIME(10, 30, -5)'), null);
    assert.strictEqual(await one('SELECT MAKETIME(839, 59, 59)'), null);
    assert.strictEqual(await one('SELECT MAKETIME(10, 30, 45)'), '10:30:45');
  });

  // A22-S3-07：ATAN2(0,0) 零向量无定义返回 NULL；其余正常切角。
  await t('A22-S3-07 ATAN2(0,0) 返回 NULL', async () => {
    assert.strictEqual(await one('SELECT ATAN2(0, 0)'), null);
    assert.ok(Math.abs(await one('SELECT ATAN2(1, 0)') - Math.PI / 2) < 1e-12);
    assert.ok(Math.abs(await one('SELECT ATAN2(1, 1)') - Math.PI / 4) < 1e-12);
  });

  // A22-S3-08：DATE_TRUNC 支持 decade / century / microsecond 等 PG 单位。
  await t('A22-S3-08 DATE_TRUNC decade/century/microsecond', async () => {
    assert.strictEqual(await one("SELECT DATE_TRUNC('decade', '2026-05-15')"), '2020-01-01 00:00:00');
    assert.strictEqual(await one("SELECT DATE_TRUNC('century', '2026-05-15')"), '2001-01-01 00:00:00');
    const micros = await one("SELECT DATE_TRUNC('microsecond', '2026-05-15 10:30:45.123456')");
    assert.ok(micros !== null && typeof micros === 'string' && micros.startsWith('2026-05-15 10:30:45'));
  });

  // A22-S3-09：独立标量函数 MICROSECOND(time) 返回微秒分量。
  await t('A22-S3-09 MICROSECOND() 返回微秒分量', async () => {
    assert.strictEqual(await one("SELECT MICROSECOND('10:30:45.123')"), 123000);
    assert.strictEqual(await one("SELECT MICROSECOND('2026-05-15 10:30:45.123456')"), 123456);
  });

  // A22-S3-10：TO_NUMBER(text) 把数值文本解析为数值。
  await t('A22-S3-10 TO_NUMBER() 解析数值文本', async () => {
    assert.strictEqual(await one("SELECT TO_NUMBER('123.45')"), 123.45);
    assert.strictEqual(await one("SELECT TO_NUMBER('1,234.56')"), 1234.56);
  });

  // A22-S3-11：CONVERT_TZ 跨时区换算（固定偏移与常用 IANA 名）。
  await t('A22-S3-11 CONVERT_TZ 时区换算', async () => {
    assert.strictEqual(
      await one("SELECT CONVERT_TZ('2026-01-01 12:00:00', 'UTC', 'America/New_York')"),
      '2026-01-01 07:00:00');
    assert.strictEqual(
      await one("SELECT CONVERT_TZ('2026-01-01 12:00:00', 'UTC', '+02:00')"),
      '2026-01-01 14:00:00');
  });

  // A22-S3-12：BIT_COUNT 按 64 位无符号位统计置 1 个数。
  await t('A22-S3-12 BIT_COUNT() 位计数', async () => {
    assert.strictEqual(await one('SELECT BIT_COUNT(5)'), 2);
    assert.strictEqual(await one('SELECT BIT_COUNT(255)'), 8);
    assert.strictEqual(await one('SELECT BIT_COUNT(0)'), 0);
  });

  // A22-S3-13：UUID_SHORT() 返回 64 位无符号整数短 ID，同会话内不重复。
  await t('A22-S3-13 UUID_SHORT() 返回短整数 ID', async () => {
    const a = await one('SELECT UUID_SHORT()');
    const b = await one('SELECT UUID_SHORT()');
    const asNum = (v) => (typeof v === 'string' && /^\d+$/.test(v)) ? Number(v) : v;
    const an = asNum(a), bn = asNum(b);
    assert.ok(typeof an === 'number' || typeof an === 'bigint');
    assert.ok(typeof bn === 'number' || typeof bn === 'bigint');
    assert.notStrictEqual(a, b);
    assert.ok(Number(an) >= 0 && Number(bn) >= 0);
  });

  // A22-S3-14：TO_BASE64 / FROM_BASE64 编解码往返。
  await t('A22-S3-14 Base64 编解码往返', async () => {
    assert.strictEqual(await one("SELECT TO_BASE64('abc')"), 'YWJj');
    assert.strictEqual(await one("SELECT FROM_BASE64('YWJj')"), 'abc');
  });

  // A22-S3-15：TO_CHAR 的 PG 月份/星期缩写与全名 token（Mon/Month/Day）归一。
  await t('A22-S3-15 TO_CHAR PG Month/Mon/Day token 归一', async () => {
    assert.strictEqual(await one("SELECT TO_CHAR('2026-05-15', 'Mon')"), 'May');
    assert.strictEqual(await one("SELECT TO_CHAR('2026-05-15', 'Month')"), 'May');
    assert.strictEqual(await one("SELECT TO_CHAR('2026-05-15', 'Day')"), 'Friday');
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
})();
