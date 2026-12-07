/* ---- 变异覆盖补强：列存快路径 / 日期边界 / SQL 分页 ----
 *
 * 背景：一次手工变异测试里，B 树上/下界两条被抓住，但下面四类变异「存活」——
 *   M1/M6 列存：测试根本没走到 lib/columnar_fast.js 的快路径；
 *   M2     SQL：LIMIT/OFFSET 只断言行数、不断言具体行，改了下界也不影响结果；
 *   M4     日期：只断言合法日期仍合法，没有钉死「溢出归一」与「越界拒绝」两个分支。
 *
 * 本文件的目标不是再报一遍已有 bug，而是把这些**路径**真正走一遍、并把
 * 结果钉到具体值：循环上下界、比较符方向、分页 cap、日期日号溢出这些
 * 常见变异算子一旦改动，下面的断言就会红。
 */
const path = require('path');
const ROOT = path.join(__dirname, '..');
const { Database } = require(path.join(ROOT, 'index.js'));

let pass = 0, fail = 0;
function ok(name, cond, got) {
  if (cond) { pass++; console.log('[OK]   ' + name); }
  else { fail++; console.log('[FAIL] ' + name + ' -> ' + JSON.stringify(got)); }
}

async function main() {
  // ============================================================
  // 1. 列存快路径（M1/M6）
  // ============================================================
  const db = new Database(':memory:', { autoSave: false });
  await db.createTable('t', {
    id: { type: 'integer', primaryKey: true },
    v: { type: 'integer' },
    s: { type: 'string' },
    d: { type: 'date' },
  });
  // 12 行：v 每 3 行一个 NULL，其余 10/20/.../110，便于钉死循环上下界
  const rows = [];
  for (let i = 1; i <= 12; i++) {
    rows.push({ id: i, v: i % 3 === 0 ? null : i * 10, s: 'n' + i, d: '2024-01-' + String(i).padStart(2, '0') });
  }
  await db.insertMany('t', rows);
  const st = db.convertToColumnar('t');
  ok('列存转换生效', st && st.engine === 'columnar' && st.rows === 12, st);

  // 1.1 纯聚合：COUNT/SUM/AVG/MIN/MAX 各自的具体值
  //     （循环写成 k <= scanLen / k < scanLen-1 会得到不同计数或 NaN）
  const agg = (await db.query(
    'SELECT COUNT(*) c, COUNT(v) cv, SUM(v) s, AVG(v) a, MIN(v) mn, MAX(v) mx FROM t'
  )).rows;
  ok('聚合 COUNT(*) = 12（上界含尾行）', agg[0][0] === 12, agg);
  ok('聚合 COUNT(v) = 8（跳过 4 个 NULL）', agg[0][1] === 8, agg);
  ok('聚合 SUM(v) = 480', agg[0][2] === 480, agg);
  ok('聚合 AVG(v) = 60', agg[0][3] === 60, agg);
  ok('聚合 MIN(v) = 10', agg[0][4] === 10, agg);
  ok('聚合 MAX(v) = 110', agg[0][5] === 110, agg);

  // 1.2 带 WHERE 的聚合：>= / < 两端都必须含/不含边界
  //     （把 >= 改成 >、< 改成 <=，计数就会从 5 变成 4 或 6）
  const wagg = (await db.query('SELECT COUNT(*) c, SUM(v) s FROM t WHERE v >= 20 AND v < 90')).rows;
  ok('WHERE 聚合 COUNT = 5（v>=20 且 v<90）', wagg[0][0] === 5, wagg);
  ok('WHERE 聚合 SUM = 260', wagg[0][1] === 260, wagg);

  // 1.3 GROUP BY：分组桶数量与每组计数
  const grp = (await db.query('SELECT v, COUNT(*) c FROM t GROUP BY v')).rows;
  ok('GROUP BY 组数 = 9（8 个非空 + NULL 一组）', grp.length === 9, grp);
  const nullGroup = grp.find(r => r[0] === null);
  ok('NULL 组计数 = 4', nullGroup && nullGroup[1] === 4, nullGroup);
  const sumOfCounts = grp.reduce((a, r) => a + r[1], 0);
  ok('各组合计 = 总行数 12', sumOfCounts === 12, sumOfCounts);

  // 1.4 BETWEEN / IN / IS NULL 走列存过滤分支
  ok('BETWEEN 20 AND 40 = 2 行（20、40，边界含两端）',
    (await db.query('SELECT COUNT(*) c FROM t WHERE v BETWEEN 20 AND 40')).rows[0][0] === 2,
    (await db.query('SELECT COUNT(*) c FROM t WHERE v BETWEEN 20 AND 40')).rows);
  ok('IN (10,50) = 2 行',
    (await db.query('SELECT COUNT(*) c FROM t WHERE v IN (10,50)')).rows[0][0] === 2,
    (await db.query('SELECT COUNT(*) c FROM t WHERE v IN (10,50)')).rows);
  ok('IS NULL = 4 行',
    (await db.query('SELECT COUNT(*) c FROM t WHERE v IS NULL')).rows[0][0] === 4,
    (await db.query('SELECT COUNT(*) c FROM t WHERE v IS NULL')).rows);

  // 1.5 列存投影 + LIMIT/OFFSET：必须断言**具体行**，不能只断言行数
  //     （cap = limit + offset 被改成 cap = limit，OFFSET 就会被吃掉）
  const page = (await db.query('SELECT id FROM t LIMIT 5 OFFSET 4')).rows;
  ok('列存 LIMIT 5 OFFSET 4 = id 5..9', JSON.stringify(page) === JSON.stringify([[5], [6], [7], [8], [9]]), page);
  const page2 = (await db.query('SELECT id FROM t ORDER BY id DESC LIMIT 3 OFFSET 2')).rows;
  ok('列存 ORDER BY DESC + OFFSET = 10,9,8', JSON.stringify(page2) === JSON.stringify([[10], [9], [8]]), page2);

  // ============================================================
  // 2. 日期边界（M4）
  // ============================================================
  // 2.1 合法日期保持原值；闰日 2024-02-29 合法、2023-02-29 必须溢出归一
  ok('2024-02-29 保持原值',
    (await db.query("SELECT CAST('2024-02-29' AS DATE) x")).rows[0][0] === '2024-02-29', null);
  // 2.2 日号溢出：库内既定口径是「按 JS 溢出归一」，即 2 月 30 → 3 月 1。
  //     这条既钉死「归一方向」，也钉死「不能悄悄丢弃」。
  await db.query("INSERT INTO t (id, d) VALUES (101, '2024-02-30')");
  await db.query("INSERT INTO t (id, d) VALUES (102, '2023-02-29')");
  const bad = (await db.query('SELECT id, d FROM t WHERE id IN (101,102) ORDER BY id')).rows;
  ok('2024-02-30 归一为 2024-03-01', bad[0] && bad[0][1] === '2024-03-01', bad);
  ok('2023-02-29（平年）归一为 2023-03-01', bad[1] && bad[1][1] === '2023-03-01', bad);

  // 2.3 越界必须拒绝（不是归一、不是静默 NULL）
  for (const badDate of ['2024-13-01', '2024-00-10', '2024-01-00', '2024-01-32']) {
    let code = null;
    try { await db.query(`INSERT INTO t (id, d) VALUES (900, '${badDate}')`); }
    catch (e) { code = e.code; }
    ok('拒绝非法日期 ' + badDate + '（1292）', code === 1292 || String(code).includes('1292'), code);
  }

  // 2.4 月末加减：不能出现 2 月 30 / 4 月 31 这种「归一后的假日期」
  ok('DATE_ADD 2024-01-31 +1 MONTH = 2024-02-29',
    (await db.query("SELECT DATE_ADD('2024-01-31', INTERVAL 1 MONTH) x")).rows[0][0] === '2024-02-29', null);
  ok('DATE_ADD 2024-02-28 +1 DAY = 2024-02-29',
    (await db.query("SELECT DATE_ADD('2024-02-28', INTERVAL 1 DAY) x")).rows[0][0] === '2024-02-29', null);
  ok('DATE_ADD 2023-02-28 +1 DAY = 2023-03-01',
    (await db.query("SELECT DATE_ADD('2023-02-28', INTERVAL 1 DAY) x")).rows[0][0] === '2023-03-01', null);
  ok('DATEDIFF 2024-03-01 - 2024-02-28 = 2',
    (await db.query("SELECT DATEDIFF('2024-03-01','2024-02-28') x")).rows[0][0] === 2, null);

  // ============================================================
  // 3. SQL 分页边界（M2）
  // ============================================================
  // 3.1 深翻页：OFFSET 必须真的跳过前面 k 行（行数相同、内容不同）
  const deep = (await db.query('SELECT id FROM t WHERE id <= 12 ORDER BY id LIMIT 3 OFFSET 9')).rows;
  ok('SQL 深翻页 OFFSET 9 = id 10,11,12', JSON.stringify(deep) === JSON.stringify([[10], [11], [12]]), deep);
  // 3.2 OFFSET 越界 → 空集，而不是回到第一页
  const over = (await db.query('SELECT id FROM t WHERE id <= 12 ORDER BY id LIMIT 3 OFFSET 99')).rows;
  ok('OFFSET 越界返回空集', JSON.stringify(over) === '[]', over);
  // 3.3 LIMIT 0 语义：find(limit:0) 返回全表，SQL 的 LIMIT 0 必须是 0 行
  const zero = (await db.query('SELECT id FROM t WHERE id <= 12 LIMIT 0')).rows;
  ok('SQL LIMIT 0 返回 0 行', zero.length === 0, zero.length);

  await db.close();

  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail) process.exit(1);
}

main().catch(e => { console.error(e); process.exit(1); });
