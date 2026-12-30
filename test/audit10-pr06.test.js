// audit10 G6 回归测试：#689 FOR UPDATE / LOCK IN SHARE MODE、#690 NULLS FIRST|LAST、
// #691 GROUP_CONCAT 内部排序 NULL 落点、#692 JOIN 表.* 列顺序、#693 CAST DECIMAL 超 2^53 精度。
// 全部经公共 API（executeSQL / Database）断言外部可观测行为。
const assert = require('assert');
const { Database } = require('../index.js');
const { executeSQL } = require('../lib/sql.js');

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`ok - ${name}`); }
  catch (e) { failed++; console.error(`not ok - ${name}\n  ${e && e.message}`); }
}

const OPTS = { safety: false };
async function exec(db, sql) {
  try { return await executeSQL(db, sql, [], OPTS); }
  catch (e) { return { __error: e }; }
}
const isErr = (r) => r && r.__error;
const closeDb = (db) => { if (db.close) db.close(); else if (db.stop) db.stop(); };

(async () => {
  // ---------- #689：SELECT ... FOR UPDATE / LOCK IN SHARE MODE ----------
  await t('#689 无事务上下文 FOR UPDATE 报明确不支持错误（非语法错、不静默忽略）', async () => {
    const db = new Database(':memory:');
    await exec(db, 'CREATE TABLE users (id INT PRIMARY KEY AUTO_INCREMENT, name TEXT)');
    await exec(db, "INSERT INTO users (name) VALUES ('Alice')");
    const r = await exec(db, 'SELECT * FROM users FOR UPDATE');
    assert(isErr(r), 'FOR UPDATE 必须报错，不能静默返回结果集');
    assert(!/Unexpected token/.test(r.__error.message), '不应再报多余 token 语法错: ' + r.__error.message);
    assert(/FOR UPDATE|row-level locking/i.test(r.__error.message), '错误信息需点明 FOR UPDATE 行锁: ' + r.__error.message);
    closeDb(db);
  });

  await t('#689 事务上下文中 FOR UPDATE 同样报明确不支持错误', async () => {
    const db = new Database(':memory:');
    await exec(db, 'CREATE TABLE users (id INT PRIMARY KEY AUTO_INCREMENT, name TEXT)');
    await exec(db, "INSERT INTO users (name) VALUES ('Alice')");
    await exec(db, 'BEGIN');
    const r = await exec(db, 'SELECT * FROM users FOR UPDATE');
    assert(isErr(r), '事务内 FOR UPDATE 也必须明确报错');
    assert(/FOR UPDATE|row-level locking/i.test(r.__error.message), '错误信息需点明 FOR UPDATE: ' + r.__error.message);
    await exec(db, 'ROLLBACK');
    closeDb(db);
  });

  await t('#689 LOCK IN SHARE MODE 同样被识别并报明确不支持错误', async () => {
    const db = new Database(':memory:');
    await exec(db, 'CREATE TABLE users (id INT PRIMARY KEY AUTO_INCREMENT, name TEXT)');
    await exec(db, "INSERT INTO users (name) VALUES ('Alice')");
    const r = await exec(db, 'SELECT * FROM users LOCK IN SHARE MODE');
    assert(isErr(r), 'LOCK IN SHARE MODE 必须报错');
    assert(/SHARE MODE|row-level locking/i.test(r.__error.message), '错误信息需点明共享锁: ' + r.__error.message);
    closeDb(db);
  });

  // ---------- #690：ORDER BY ... NULLS FIRST / LAST ----------
  await t('#690 DESC NULLS LAST：非空值在前，NULL 落在最后', async () => {
    const db = new Database(':memory:');
    await exec(db, 'CREATE TABLE n (id INT PRIMARY KEY AUTO_INCREMENT, name TEXT, age INT)');
    await exec(db, "INSERT INTO n (name, age) VALUES ('Alice',30),('Bob',25),('小明',NULL)");
    const r = await exec(db, 'SELECT name, age FROM n ORDER BY age DESC NULLS LAST');
    assert(!isErr(r), '不应报错: ' + (isErr(r) && r.__error.message));
    const names = r.rows.map(x => x[0]);
    assert.deepStrictEqual(names, ['Alice', 'Bob', '小明']);
    closeDb(db);
  });

  await t('#690 ASC NULLS FIRST：NULL 落在最前', async () => {
    const db = new Database(':memory:');
    await exec(db, 'CREATE TABLE n (id INT PRIMARY KEY AUTO_INCREMENT, name TEXT, age INT)');
    await exec(db, "INSERT INTO n (name, age) VALUES ('Alice',30),('Bob',25),('小明',NULL)");
    const r = await exec(db, 'SELECT name, age FROM n ORDER BY age ASC NULLS FIRST');
    assert(!isErr(r), '不应报错: ' + (isErr(r) && r.__error.message));
    const names = r.rows.map(x => x[0]);
    assert.deepStrictEqual(names, ['小明', 'Bob', 'Alice']);
    closeDb(db);
  });

  await t('#690 DESC NULLS FIRST：即使降序，NULL 也强制在最前', async () => {
    const db = new Database(':memory:');
    await exec(db, 'CREATE TABLE n (id INT PRIMARY KEY AUTO_INCREMENT, name TEXT, age INT)');
    await exec(db, "INSERT INTO n (name, age) VALUES ('Alice',30),('Bob',25),('小明',NULL)");
    const r = await exec(db, 'SELECT name, age FROM n ORDER BY age DESC NULLS FIRST');
    const names = r.rows.map(x => x[0]);
    assert.deepStrictEqual(names, ['小明', 'Alice', 'Bob']);
    closeDb(db);
  });

  await t('#690 ASC NULLS LAST：即使升序，NULL 也强制在最后', async () => {
    const db = new Database(':memory:');
    await exec(db, 'CREATE TABLE n (id INT PRIMARY KEY AUTO_INCREMENT, name TEXT, age INT)');
    await exec(db, "INSERT INTO n (name, age) VALUES ('Alice',30),('Bob',25),('小明',NULL)");
    const r = await exec(db, 'SELECT name, age FROM n ORDER BY age ASC NULLS LAST');
    const names = r.rows.map(x => x[0]);
    assert.deepStrictEqual(names, ['Bob', 'Alice', '小明']);
    closeDb(db);
  });

  await t('#690 不带 NULLS 修饰的默认口径不变：ASC NULL 先、DESC NULL 后', async () => {
    const db = new Database(':memory:');
    await exec(db, 'CREATE TABLE n (id INT PRIMARY KEY AUTO_INCREMENT, name TEXT, age INT)');
    await exec(db, "INSERT INTO n (name, age) VALUES ('Alice',30),('Bob',25),('小明',NULL)");
    const asc = await exec(db, 'SELECT name FROM n ORDER BY age ASC');
    const desc = await exec(db, 'SELECT name FROM n ORDER BY age DESC');
    assert.deepStrictEqual(asc.rows.map(x => x[0]), ['小明', 'Bob', 'Alice']);
    assert.deepStrictEqual(desc.rows.map(x => x[0]), ['Alice', 'Bob', '小明']);
    closeDb(db);
  });

  // ---------- #691：GROUP_CONCAT 内部 ORDER BY 的 NULL 落点 ----------
  await t('#691 GROUP_CONCAT(ORDER BY age ASC)：NULL 排最前，与全局 ORDER BY 一致', async () => {
    const db = new Database(':memory:');
    await exec(db, 'CREATE TABLE g (id INT PRIMARY KEY AUTO_INCREMENT, name TEXT, age INT)');
    await exec(db, "INSERT INTO g (name, age) VALUES ('Alice',30),('Bob',25),('陈大文',35),('小明',NULL),('Eve',28),('Frank',42)");
    const r = await exec(db, 'SELECT GROUP_CONCAT(name ORDER BY age ASC) g FROM g');
    assert(!isErr(r), '不应报错: ' + (isErr(r) && r.__error.message));
    assert.strictEqual(r.rows[0][0], '小明,Bob,Eve,Alice,陈大文,Frank');
    closeDb(db);
  });

  await t('#691 GROUP_CONCAT(ORDER BY age DESC)：NULL 排最后，与全局 ORDER BY 一致', async () => {
    const db = new Database(':memory:');
    await exec(db, 'CREATE TABLE g (id INT PRIMARY KEY AUTO_INCREMENT, name TEXT, age INT)');
    await exec(db, "INSERT INTO g (name, age) VALUES ('Alice',30),('Bob',25),('陈大文',35),('小明',NULL),('Eve',28),('Frank',42)");
    const r = await exec(db, 'SELECT GROUP_CONCAT(name ORDER BY age DESC) g FROM g');
    assert.strictEqual(r.rows[0][0], 'Frank,陈大文,Alice,Eve,Bob,小明');
    closeDb(db);
  });

  // ---------- #692：JOIN 表.* 按表定义顺序展开 ----------
  await t('#692 o.* 展开列序与单表 SELECT * 一致（主键 id 不再被挤到末尾）', async () => {
    const db = new Database(':memory:');
    await exec(db, 'CREATE TABLE users (id INT PRIMARY KEY AUTO_INCREMENT, name TEXT, age INT)');
    await exec(db, 'CREATE TABLE orders (id INT PRIMARY KEY AUTO_INCREMENT, user_id INT, amount DECIMAL(10,2), status TEXT)');
    await exec(db, "INSERT INTO users (name, age) VALUES ('Alice', 30)");
    await exec(db, "INSERT INTO orders (user_id, amount, status) VALUES (1, 100.5, 'paid')");
    const r = await exec(db, 'SELECT u.name, o.* FROM users u JOIN orders o ON u.id=o.user_id LIMIT 1');
    assert(!isErr(r), '不应报错: ' + (isErr(r) && r.__error.message));
    assert.deepStrictEqual(r.columns, ['name', 'id', 'user_id', 'amount', 'status']);
    assert.deepStrictEqual(r.rows[0], ['Alice', 1, 1, '100.50', 'paid']); // audit17 U8-07: DECIMAL(10,2) 固定两位小数输出
    const s = await exec(db, 'SELECT * FROM orders LIMIT 1');
    assert.deepStrictEqual(s.columns, ['id', 'user_id', 'amount', 'status']);
    closeDb(db);
  });

  await t('#692 JOIN 裸 SELECT * 按左表→右表 schema 顺序输出', async () => {
    const db = new Database(':memory:');
    await exec(db, 'CREATE TABLE users (id INT PRIMARY KEY AUTO_INCREMENT, name TEXT, age INT)');
    await exec(db, 'CREATE TABLE orders (id INT PRIMARY KEY AUTO_INCREMENT, user_id INT, amount DECIMAL(10,2), status TEXT)');
    await exec(db, "INSERT INTO users (name, age) VALUES ('Alice', 30)");
    await exec(db, "INSERT INTO orders (user_id, amount, status) VALUES (1, 100.5, 'paid')");
    const r = await exec(db, 'SELECT * FROM users u JOIN orders o ON u.id=o.user_id LIMIT 1');
    assert.deepStrictEqual(r.columns, ['u.id', 'u.name', 'u.age', 'o.id', 'o.user_id', 'o.amount', 'o.status']);
    closeDb(db);
  });

  // ---------- #693：CAST DECIMAL 超 2^53 不经 Number() 中转 ----------
  await t('#693 CAST(9007199254740993 AS DECIMAL) 保留精确整数', async () => {
    const db = new Database(':memory:');
    const r = await exec(db, "SELECT CAST('9007199254740993' AS DECIMAL)");
    assert(!isErr(r), '不应报错: ' + (isErr(r) && r.__error.message));
    assert.strictEqual(String(r.rows[0][0]), '9007199254740993');
    closeDb(db);
  });

  await t('#693 CAST(超大十进制 AS DECIMAL(20,2)) 保留两位小数精确值', async () => {
    const db = new Database(':memory:');
    // 整数位 18 位（= DECIMAL(20,2) 允许的 p-s=18 位），仍远超 2^53，验证 BigInt 精确路径。
    const r = await exec(db, "SELECT CAST('123456789012345678.5' AS DECIMAL(20,2))");
    assert.strictEqual(String(r.rows[0][0]), '123456789012345678.50');
    closeDb(db);
  });

  await t('#693 不回归：小数值 DECIMAL 标度四舍五入仍为 number', async () => {
    const db = new Database(':memory:');
    const r = await exec(db, 'SELECT CAST(123.456 AS DECIMAL(10,2))');
    assert.strictEqual(r.rows[0][0], 123.46);
    const p = await exec(db, "SELECT CAST('12abc' AS DECIMAL)");
    assert.strictEqual(p.rows[0][0], 12);
    const n = await exec(db, 'SELECT CAST(NULL AS DECIMAL)');
    assert.strictEqual(n.rows[0][0], null);
    closeDb(db);
  });

  // ---------- 解析器零连带回归：常规 SELECT 形态 ----------
  await t('回归：JOIN + 聚合 + 别名 + 子查询 + ORDER BY + CAST + 窗口函数正常', async () => {
    const db = new Database(':memory:');
    await exec(db, 'CREATE TABLE p (id INT PRIMARY KEY, grp TEXT, v INT)');
    await exec(db, "INSERT INTO p VALUES (1,'a',10),(2,'a',20),(3,'b',30),(4,'b',40)");
    const join = await exec(db, 'SELECT p1.id, p2.v FROM p p1 JOIN p p2 ON p1.grp=p2.grp ORDER BY p1.id, p2.v LIMIT 4');
    assert(!isErr(join), 'JOIN/ORDER BY: ' + (isErr(join) && join.__error.message));
    assert.strictEqual(join.rows.length, 4);
    const agg = await exec(db, 'SELECT grp, COUNT(*) c, SUM(v) s FROM p GROUP BY grp ORDER BY grp');
    assert(!isErr(agg), '聚合: ' + (isErr(agg) && agg.__error.message));
    const byGrp = Object.fromEntries(agg.rows.map(x => [x[0], x]));
    assert.deepStrictEqual(byGrp['a'], ['a', 2, 30]);
    assert.deepStrictEqual(byGrp['b'], ['b', 2, 70]);
    const sub = await exec(db, 'SELECT id, v FROM p WHERE v > (SELECT AVG(v) FROM p) ORDER BY id');
    assert(!isErr(sub), '子查询: ' + (isErr(sub) && sub.__error.message));
    assert.deepStrictEqual(sub.rows.map(x => x[0]), [3, 4]);
    const cast = await exec(db, "SELECT CAST(v AS SIGNED) FROM p WHERE id=1");
    assert.strictEqual(cast.rows[0][0], 10);
    const win = await exec(db, 'SELECT id, grp, ROW_NUMBER() OVER (PARTITION BY grp ORDER BY v) rn FROM p ORDER BY id');
    assert(!isErr(win), '窗口函数: ' + (isErr(win) && win.__error.message));
    assert.strictEqual(win.rows.length, 4);
    closeDb(db);
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
})().catch(e => {
  console.log('[FAIL] unexpected exception: ' + (e && e.stack ? e.stack.split('\n').slice(0, 3).join('\n') : e));
  process.exit(1);
});
