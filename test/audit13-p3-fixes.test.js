/* ---- audit13 P3 收尾：TIMEDIFF / 小数秒 / SCAN TYPE / import 退出码 ----
 * 五条都属「常见写法缺一块」，逐条一修一回归：
 *   D/09 TIMEDIFF 未实现（1305）
 *   D/08 UNIX_TIMESTAMP / FROM_UNIXTIME 丢小数秒
 *   E/04 Redis `SCAN ... TYPE` 被静默忽略
 *   C/07 `jsql import` 部分语句失败退出码仍为 0
 */
const assert = require('assert');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { execFileSync } = require('child_process');
const ROOT = path.join(__dirname, '..');
const { Database } = require(path.join(ROOT, 'index.js'));
const { executeSQL } = require(path.join(ROOT, 'lib/sql.js'));
const { RedisServer } = require(path.join(ROOT, 'lib/redis_server.js'));

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log('ok - ' + name); }
  catch (e) { failed++; console.error('not ok - ' + name + '\n  ' + (e && e.message)); }
}

(async () => {
  const db = new Database(':memory:');
  const one = async (sql) => {
    const r = await executeSQL(db, sql, { safety: false });
    return r.rows && r.rows[0] ? r.rows[0][0] : undefined;
  };

  // ------------------------------------------------------------
  // D/09 TIMEDIFF
  // ------------------------------------------------------------
  await t('TIMEDIFF 纯 TIME 对：10:05:00 - 08:00:00 = 02:05:00', async () => {
    assert.strictEqual(await one("SELECT TIMEDIFF('10:05:00','08:00:00')"), '02:05:00');
  });

  await t('TIMEDIFF DATETIME 对：跨天得 26:00:00（小时可超 24）', async () => {
    assert.strictEqual(await one("SELECT TIMEDIFF('2020-01-02 10:00:00','2020-01-01 08:00:00')"), '26:00:00');
  });

  await t('TIMEDIFF 负值带前导减号', async () => {
    assert.strictEqual(await one("SELECT TIMEDIFF('08:00:00','10:05:00')"), '-02:05:00');
  });

  await t('TIMEDIFF 类型混用（TIME vs DATETIME）返回 NULL', async () => {
    assert.strictEqual(await one("SELECT TIMEDIFF('10:00:00','2020-01-01 08:00:00')"), null);
  });

  await t('TIMEDIFF NULL 传播', async () => {
    assert.strictEqual(await one('SELECT TIMEDIFF(NULL, \'08:00:00\')'), null);
  });

  // ------------------------------------------------------------
  // D/08 小数秒
  // ------------------------------------------------------------
  await t("UNIX_TIMESTAMP 保留毫秒：'...00.123' → 1577836800.123", async () => {
    assert.strictEqual(await one("SELECT UNIX_TIMESTAMP('2020-01-01 00:00:00.123')"), 1577836800.123);
  });

  await t('UNIX_TIMESTAMP 整数秒仍返回整数（不引入 .000 尾巴）', async () => {
    assert.strictEqual(await one("SELECT UNIX_TIMESTAMP('2020-01-01 00:00:00')"), 1577836800);
  });

  await t('UNIX_TIMESTAMP(NULL) 仍是 NULL（#257 不回归）', async () => {
    assert.strictEqual(await one('SELECT UNIX_TIMESTAMP(NULL)'), null);
  });

  await t("FROM_UNIXTIME 保留毫秒：1577836800.123 → '...00.123'", async () => {
    assert.strictEqual(await one('SELECT FROM_UNIXTIME(1577836800.123)'), '2020-01-01 00:00:00.123');
  });

  await t('FROM_UNIXTIME 整数秒输出无小数（#256 不回归）', async () => {
    assert.strictEqual(await one('SELECT FROM_UNIXTIME(1577836800)'), '2020-01-01 00:00:00');
  });

  await t('UNIX_TIMESTAMP → FROM_UNIXTIME 往返保真', async () => {
    assert.strictEqual(await one('SELECT FROM_UNIXTIME(UNIX_TIMESTAMP(\'2020-01-01 00:00:00.500\'))'), '2020-01-01 00:00:00.500');
  });

  // ------------------------------------------------------------
  // E/04 Redis SCAN ... TYPE
  // ------------------------------------------------------------
  await t('SCAN TYPE 只返回指定类型，且可与其他类型共存', async () => {
    const s = new RedisServer({ port: 0 });
    s.execute('SET', ['s1', 'v']);
    s.execute('SET', ['s2', 'v']);
    s.execute('LPUSH', ['l1', 'a']);
    s.execute('HSET', ['h1', 'f', 'v']);
    s.execute('SADD', ['set1', 'm']);

    const all = s.execute('SCAN', ['0']);
    assert.deepStrictEqual(all[1].sort(), ['h1', 'l1', 's1', 's2', 'set1']);

    assert.deepStrictEqual(s.execute('SCAN', ['0', 'TYPE', 'string'])[1].sort(), ['s1', 's2']);
    assert.deepStrictEqual(s.execute('SCAN', ['0', 'TYPE', 'list']), ['0', ['l1']]);
    assert.deepStrictEqual(s.execute('SCAN', ['0', 'TYPE', 'hash']), ['0', ['h1']]);
    assert.deepStrictEqual(s.execute('SCAN', ['0', 'TYPE', 'set']), ['0', ['set1']]);
    // MATCH 与 TYPE 同时给出时必须取交集
    assert.deepStrictEqual(s.execute('SCAN', ['0', 'MATCH', 's*', 'TYPE', 'string'])[1].sort(), ['s1', 's2']);
    // 不存在的类型 → 空列表（不是「忽略 TYPE 返回全部」）
    assert.deepStrictEqual(s.execute('SCAN', ['0', 'TYPE', 'zset']), ['0', []]);
    // 大小写不敏感（Redis 类型名按小写返回）
    assert.deepStrictEqual(s.execute('SCAN', ['0', 'TYPE', 'LIST']), ['0', ['l1']]);
  });

  // ------------------------------------------------------------
  // C/07 jsql import 部分失败退出码
  // ------------------------------------------------------------
  await t('import 有失败语句 → 退出码 1；全成功 → 0', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsql-imp-'));
    const bad = path.join(dir, 'bad.sql');
    fs.writeFileSync(bad, 'CREATE TABLE ok1 (id INT PRIMARY KEY);\nINSERT INTO nope (x) VALUES (1);\nCREATE TABLE ok2 (id INT PRIMARY KEY);\n');
    const good = path.join(dir, 'good.sql');
    fs.writeFileSync(good, 'CREATE TABLE g1 (id INT PRIMARY KEY);\nINSERT INTO g1 (id) VALUES (1);\n');

    const run = (file, dbPath, extra = []) => {
      try {
        const out = execFileSync(process.execPath, [path.join(ROOT, 'bin/jsql'), 'import', file, '--db', dbPath, ...extra],
          { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
        return { code: 0, out };
      } catch (e) {
        return { code: e.status == null ? 1 : e.status, out: String(e.stdout || '') + String(e.stderr || '') };
      }
    };

    const rBad = run(bad, path.join(dir, 'bad.json'));
    assert.strictEqual(rBad.code, 1, '部分失败应非 0，实际 ' + rBad.code + ' 输出：' + rBad.out);
    assert.ok(/1 error/i.test(rBad.out), '应报告 1 条错误：' + rBad.out);

    const rGood = run(good, path.join(dir, 'good.json'));
    assert.strictEqual(rGood.code, 0, '全成功应 0，实际 ' + rGood.code + ' 输出：' + rGood.out);

    // --json 模式同样要反映失败
    const rJson = run(bad, path.join(dir, 'bad2.json'), ['--json']);
    assert.strictEqual(rJson.code, 1, '--json 模式部分失败也应非 0');
    assert.ok(/"ok":false/.test(rJson.out), '--json 应回 ok:false：' + rJson.out);
  });

  await db.stop();
  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) process.exit(1);
})().catch(e => { console.error(e); process.exit(1); });
