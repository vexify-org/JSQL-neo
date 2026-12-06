// audit10 G5 回归测试：S5/01→#684, S5/02→#685, S5/03→#686, S5/04→#687, S5/05→#688
// SQL 解析器 A 组 —— 全部经公共 API（executeSQL / Database）断言外部可观测行为。
const assert = require('assert');
const { Database } = require('../index.js');
const { executeSQL } = require('../lib/sql.js');

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`ok - ${name}`); }
  catch (e) { failed++; console.error(`not ok - ${name}\n  ${e && e.message}`); }
}

const OPTS = { safety: false };
async function exec(db, sql, params) {
  try { return await executeSQL(db, sql, params || [], OPTS); }
  catch (e) { return { __error: e }; }
}
const isErr = (r) => r && r.__error;

(async () => {
// ---------- #684：CREATE TABLE ... AS SELECT（CTAS）建表并复制行 ----------
await t('audit10 #684 CTAS: CREATE TABLE t2 AS SELECT 复制结果行与列', async () => {
  const db = new Database(':memory:');
  await exec(db, 'CREATE TABLE users (id INT PRIMARY KEY AUTO_INCREMENT, name TEXT, age INT)');
  await exec(db, "INSERT INTO users (name, age) VALUES ('Alice', 30), ('Bob', 25)");
  const r = await exec(db, 'CREATE TABLE t2 AS SELECT id, name FROM users');
  assert(!isErr(r), 'CTAS 不应报错: ' + (isErr(r) && r.__error.message));
  assert.strictEqual(r.affectedRows, 2);
  const rows = (await exec(db, 'SELECT id, name FROM t2 ORDER BY id')).rows;
  assert.deepStrictEqual(rows, [[1, 'Alice'], [2, 'Bob']]);
  await db.close();
});

await t('audit10 #684 CTAS: 括号写法 CREATE TABLE t3 AS (SELECT ...) 同样可用', async () => {
  const db = new Database(':memory:');
  await exec(db, 'CREATE TABLE users (id INT PRIMARY KEY AUTO_INCREMENT, name TEXT, age INT)');
  await exec(db, "INSERT INTO users (name, age) VALUES ('Alice', 30)");
  const r = await exec(db, 'CREATE TABLE t3 AS (SELECT id, age FROM users)');
  assert(!isErr(r), '括号 CTAS 不应报错: ' + (isErr(r) && r.__error.message));
  const rows = (await exec(db, 'SELECT id, age FROM t3')).rows;
  assert.deepStrictEqual(rows, [[1, 30]]);
  await db.close();
});

await t('audit10 #684 回归：普通 CREATE TABLE（列定义/主键/自增）不受 CTAS 分支影响', async () => {
  const db = new Database(':memory:');
  const r = await exec(db, 'CREATE TABLE ord (id INT PRIMARY KEY, item TEXT, qty INT)');
  assert(!isErr(r), '普通建表不应报错: ' + (isErr(r) && r.__error.message));
  await exec(db, "INSERT INTO ord (id, item, qty) VALUES (1, 'pen', 3)");
  const rows = (await exec(db, 'SELECT item, qty FROM ord WHERE id = 1')).rows;
  assert.deepStrictEqual(rows, [['pen', 3]]);
  await db.close();
});

// ---------- #685：JSON 箭头取值与算术连用，路径键不再吞掉 + 1 ----------
await t('audit10 #685 profile->\'$.level\' + 1 先取值再运算（不再静默 NULL）', async () => {
  const db = new Database(':memory:');
  await exec(db, 'CREATE TABLE users (id INT PRIMARY KEY AUTO_INCREMENT, name TEXT, profile JSON)');
  await exec(db, "INSERT INTO users (name, profile) VALUES ('Alice', '{\"level\":3}')");
  const r1 = await exec(db, "SELECT profile->'$.level' + 1 FROM users WHERE id=1");
  assert(!isErr(r1), '-> 加算术不应报错: ' + (isErr(r1) && r1.__error.message));
  assert.deepStrictEqual(r1.rows, [[4]]);
  const r2 = await exec(db, "SELECT profile->>'$.level' + 1 FROM users WHERE id=1");
  assert(!isErr(r2), '->> 加算术不应报错: ' + (isErr(r2) && r2.__error.message));
  assert.deepStrictEqual(r2.rows, [[4]]);
  // 加括号的既有写法保持正确
  const r3 = await exec(db, "SELECT (profile->'$.level') + 1 FROM users WHERE id=1");
  assert.deepStrictEqual(r3.rows, [[4]]);
  await db.close();
});

// ---------- #686：UPDATE ... JOIN / DELETE ... JOIN 多表关联写 ----------
await t('audit10 #686 UPDATE ... JOIN ... ON ... SET 按连接关系更新目标表', async () => {
  const db = new Database(':memory:');
  await exec(db, 'CREATE TABLE users (id INT PRIMARY KEY AUTO_INCREMENT, name TEXT, age INT)');
  await exec(db, 'CREATE TABLE orders (id INT PRIMARY KEY AUTO_INCREMENT, user_id INT, amount DECIMAL(10,2), status TEXT)');
  await exec(db, "INSERT INTO users (name, age) VALUES ('Alice', 30), ('Bob', 40)");
  await exec(db, "INSERT INTO orders (user_id, amount, status) VALUES (1, 100.5, 'paid'), (2, 200, 'open')");
  const r = await exec(db, 'UPDATE users u JOIN orders o ON u.id=o.user_id SET u.age = o.amount WHERE o.id=1');
  assert(!isErr(r), 'UPDATE JOIN 不应报错: ' + (isErr(r) && r.__error.message));
  assert.strictEqual(r.affectedRows, 1);
  const rows = (await exec(db, 'SELECT id, age FROM users ORDER BY id')).rows;
  // age 为 INT 列，100.5 按既有类型归一落库；关键是关联取值已写入目标行
  assert.strictEqual(Number(rows[0][1]) >= 100, true, 'Alice 年龄应取自订单金额，实际: ' + rows[0][1]);
  assert.strictEqual(rows[1][1], 40, '未匹配的 Bob 不受影响');
  await db.close();
});

await t('audit10 #686 DELETE 别名 FROM 表 JOIN ... ON ... 按连接条件删除目标行', async () => {
  const db = new Database(':memory:');
  await exec(db, 'CREATE TABLE users (id INT PRIMARY KEY AUTO_INCREMENT, name TEXT, age INT)');
  await exec(db, 'CREATE TABLE orders (id INT PRIMARY KEY AUTO_INCREMENT, user_id INT, amount DECIMAL(10,2), status TEXT)');
  await exec(db, "INSERT INTO users (name, age) VALUES ('Alice', 30), ('Bob', 40)");
  await exec(db, "INSERT INTO orders (user_id, amount, status) VALUES (1, 100.5, 'paid'), (2, 200, 'open')");
  const r = await exec(db, 'DELETE o FROM orders o JOIN users u ON o.user_id=u.id WHERE o.id=2');
  assert(!isErr(r), 'DELETE JOIN 不应报错: ' + (isErr(r) && r.__error.message));
  assert.strictEqual(r.affectedRows, 1);
  const rows = (await exec(db, 'SELECT id, user_id FROM orders ORDER BY id')).rows;
  assert.deepStrictEqual(rows, [[1, 1]]);
  await db.close();
});

// ---------- #687：标准 SQL 类型字面量 DATE '...' ----------
await t('audit10 #687 WHERE created_at = DATE \'2024-01-15\' 命中日期行', async () => {
  const db = new Database(':memory:');
  await exec(db, 'CREATE TABLE users (id INT PRIMARY KEY AUTO_INCREMENT, created_at DATE)');
  await exec(db, "INSERT INTO users (created_at) VALUES ('2024-01-15')");
  const r = await exec(db, "SELECT * FROM users WHERE created_at = DATE '2024-01-15'");
  assert(!isErr(r), 'DATE 字面量比较不应报错: ' + (isErr(r) && r.__error.message));
  assert.strictEqual(r.rows.length, 1);
  assert.deepStrictEqual(r.rows[0], [1, '2024-01-15']);
  await db.close();
});

await t('audit10 #687 裸表达式 SELECT DATE \'2024-01-15\' 返回日期字面量', async () => {
  const db = new Database(':memory:');
  const r = await exec(db, "SELECT DATE '2024-01-15'");
  assert(!isErr(r), '裸 DATE 字面量不应报错: ' + (isErr(r) && r.__error.message));
  assert.deepStrictEqual(r.rows, [['2024-01-15']]);
  await db.close();
});

// ---------- #688：系统变量 @@version / @@version_comment 不再被误判为命名参数 ----------
await t('audit10 #688 SELECT @@version / @@version_comment 解析为内置会话变量', async () => {
  const db = new Database(':memory:');
  const r1 = await exec(db, 'SELECT @@version');
  assert(!isErr(r1), '@@version 不应报参数错: ' + (isErr(r1) && r1.__error.message));
  assert(typeof r1.rows[0][0] === 'string' && r1.rows[0][0].length > 0);
  const r2 = await exec(db, 'SELECT @@version_comment');
  assert(!isErr(r2), '@@version_comment 不应报参数错: ' + (isErr(r2) && r2.__error.message));
  assert(typeof r2.rows[0][0] === 'string' && r2.rows[0][0].length > 0);
  await db.close();
});

// ---------- 常规形态回归：JOIN 聚合 / 子查询 / 占位符 / 单表 UPDATE/DELETE ----------
await t('audit10 G5 回归：SELECT JOIN 聚合 + GROUP BY 行为不变', async () => {
  const db = new Database(':memory:');
  await exec(db, 'CREATE TABLE a(id INT PRIMARY KEY, g TEXT, v INT)');
  await exec(db, 'CREATE TABLE b(id INT PRIMARY KEY, aid INT, score INT)');
  await exec(db, "INSERT INTO a VALUES (1,'x',10),(2,'x',20),(3,'y',30)");
  await exec(db, 'INSERT INTO b VALUES (1,1,100),(2,1,200),(3,2,50)');
  const r = await exec(db, 'SELECT a.g, SUM(b.score) s FROM a JOIN b ON a.id=b.aid GROUP BY a.g ORDER BY a.g');
  assert(!isErr(r));
  assert.deepStrictEqual(r.rows, [['x', 350]]);
  await db.close();
});

await t('audit10 G5 回归：WHERE 子查询（IN）行为不变', async () => {
  const db = new Database(':memory:');
  await exec(db, 'CREATE TABLE a(id INT PRIMARY KEY, g TEXT, v INT)');
  await exec(db, 'CREATE TABLE b(id INT PRIMARY KEY, aid INT, score INT)');
  await exec(db, "INSERT INTO a VALUES (1,'x',10),(2,'x',20),(3,'y',30)");
  await exec(db, 'INSERT INTO b VALUES (1,1,100),(2,1,200),(3,2,50)');
  const r = await exec(db, 'SELECT id FROM a WHERE id IN (SELECT aid FROM b WHERE score > 100)');
  assert(!isErr(r));
  assert.deepStrictEqual(r.rows, [[1]]);
  await db.close();
});

await t('audit10 G5 回归：? 与 $1 占位符绑定语义不变', async () => {
  const db = new Database(':memory:');
  await exec(db, 'CREATE TABLE a(id INT PRIMARY KEY, g TEXT, v INT)');
  await exec(db, "INSERT INTO a VALUES (1,'x',10),(2,'x',20),(3,'y',30)");
  const q = await exec(db, 'SELECT id FROM a WHERE id = ?', [2]);
  assert(!isErr(q));
  assert.deepStrictEqual(q.rows, [[2]]);
  const d = await exec(db, 'SELECT id FROM a WHERE id = $1', [3]);
  assert(!isErr(d));
  assert.deepStrictEqual(d.rows, [[3]]);
  await db.close();
});

await t('audit10 G5 回归：单表 UPDATE / DELETE 常规形态不变', async () => {
  const db = new Database(':memory:');
  await exec(db, 'CREATE TABLE a(id INT PRIMARY KEY, v INT)');
  await exec(db, 'INSERT INTO a VALUES (1,10),(2,20)');
  const u = await exec(db, 'UPDATE a SET v = v + 1 WHERE id = 1');
  assert(!isErr(u));
  assert.strictEqual(u.affectedRows, 1);
  const after = (await exec(db, 'SELECT v FROM a WHERE id = 1')).rows;
  assert.deepStrictEqual(after, [[11]]);
  const d = await exec(db, 'DELETE FROM a WHERE id = 2');
  assert(!isErr(d));
  assert.strictEqual(d.affectedRows, 1);
  const rest = (await exec(db, 'SELECT COUNT(*) c FROM a')).rows;
  assert.deepStrictEqual(rest, [[1]]);
  await db.close();
});

console.log(`${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
})();
