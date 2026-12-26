# SQL 参考

> 适用于 **v6.10.5**。
>
> 安全提示：`executeSQL` 安全模式（默认开启）只允许**单条**语句，并拒绝
> `DROP TABLE` / `DROP INDEX`，以及无 WHERE 的
> `TRUNCATE` / `DELETE` / `UPDATE`（含 `WITH ... DELETE`）。需要写入时传
> `{ allowWrites: true }`（仅放行 `DROP INDEX` 等显式索引/普通写入 DDL；无 WHERE 的全表 `UPDATE`/`DELETE`、`TRUNCATE`、`DROP TABLE` 仍会被破坏性守卫拦截），或 `{ safety: false }` 关闭全部安全检查。协议服务器已默认放行写入。

## DDL

```sql
-- 创建表
CREATE TABLE users (
  id INT PRIMARY KEY AUTO_INCREMENT,
  name TEXT NOT NULL,
  email TEXT UNIQUE,
  age INT DEFAULT 0,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- 创建表（带索引）
CREATE TABLE orders (
  id INT PRIMARY KEY,
  user_id INT,
  total DECIMAL(10,2)
);
CREATE INDEX idx_user ON orders(user_id);
CREATE UNIQUE INDEX idx_email ON orders(email);

-- 改表
ALTER TABLE users ADD COLUMN phone TEXT;
ALTER TABLE users RENAME COLUMN phone TO mobile;
ALTER TABLE users DROP COLUMN mobile;
ALTER TABLE orders DROP INDEX idx_user;
ALTER TABLE users RENAME TO people;

-- 清空 / 删除
TRUNCATE TABLE people;
DROP TABLE IF EXISTS people;
DROP TABLE IF EXISTS orders;
```

### 标识符与保留字

MySQL 里属于**非保留**的关键字可以直接当表名/列名，不必加反引号：

```sql
CREATE TABLE events (
  id INT PRIMARY KEY,
  date DATE,          -- date / text / count / engine / first / after …
  text TEXT,          -- 这些都不是保留字
  count INT
);
SELECT date, count FROM events WHERE date = '2026-01-01';
```

真正的保留字（`key` / `order` / `group` / `index` / `column` / `table` /
`case` / `when` / `end` / `select` / `from` …）仍须用反引号：

```sql
CREATE TABLE t (`key` TEXT, `order` INT);
SELECT `key`, `order` FROM t;
```

> 标识符区分大小写：建了 `myCol` 就要写 `myCol`，写 `mycol` 取不到值。

### 日期与定点数结果口径

- `TIMESTAMP` 列内部按 UTC epoch 秒存储，但 `SELECT` 读出的结果与 `DATE`/`DATETIME`/`NOW()` 一致为 UTC 墙上时间串（`YYYY-MM-DD HH:MM:SS`；`TIMESTAMP(n)` 亚秒保留 `.mmm`），不暴露内部 epoch；需要 epoch 时显式用 `UNIX_TIMESTAMP(col)`。
- `DECIMAL(p,s)` 列固定按标度 `s` 输出小数位（如 `DECIMAL(10,2)` 读出 `'11.00'`、`'3.50'`）；`SUM`/`AVG` 等聚合按十进制定点数精确求和，不再出现 `24.509999999999998` 这类二进制浮点尾巴。

## DML

```sql
-- 插入
INSERT INTO users (name, age) VALUES ('Alice', 30);
INSERT INTO users (name) VALUES ('Bob'), ('Carol');
INSERT INTO users (name, age) VALUES ('Dave', 25);

-- 更新
UPDATE users SET age = 31 WHERE id = 1;
UPDATE users SET age = age + 1 WHERE name = 'Alice';

-- 删除
DELETE FROM users WHERE id = 2;
DELETE FROM users WHERE age < 18;
```

## 查询

```sql
-- 基础查询
SELECT * FROM users WHERE age >= 18 ORDER BY name LIMIT 10;
SELECT id, name, email FROM users WHERE id > 5;

-- 聚合
SELECT COUNT(*) AS total, AVG(age), SUM(salary), MAX(age), MIN(age) FROM users;
SELECT status, COUNT(*) FROM users GROUP BY status HAVING COUNT(*) > 1;

-- 条件
SELECT * FROM users WHERE name LIKE 'A%';
SELECT * FROM users WHERE id IN (1, 2, 3);
SELECT * FROM users WHERE age BETWEEN 18 AND 65;
```

## 高级

```sql
-- JOIN
SELECT u.name, o.total FROM users u JOIN orders o ON u.id = o.user_id;
SELECT * FROM t1 LEFT JOIN t2 ON t1.id = t2.t1_id;

-- 子查询
SELECT * FROM users WHERE id IN (SELECT user_id FROM orders WHERE total > 100);

-- CTE（公用表表达式）
WITH active_users AS (
  SELECT * FROM users WHERE status = 'active'
)
SELECT * FROM active_users WHERE age > 30;

-- 递归 CTE
WITH RECURSIVE cnt(x) AS (
  SELECT 1 UNION ALL SELECT x + 1 FROM cnt WHERE x < 10
)
SELECT x FROM cnt;

-- 窗口函数
SELECT name, salary,
  RANK() OVER (ORDER BY salary DESC) as rank,
  AVG(salary) OVER (PARTITION BY dept) as dept_avg
FROM employees;

-- JSON
SELECT json_extract(data, '$.name') FROM t;
SELECT data->>'$.name' FROM t;
```

## 事务与保存点

```sql
BEGIN;
INSERT INTO users (id, name) VALUES (1, 'a');

SAVEPOINT after_first;      -- 记一个可回滚的位置
INSERT INTO users (id, name) VALUES (2, 'b');
UPDATE users SET name = 'B' WHERE id = 1;

ROLLBACK TO SAVEPOINT after_first;   -- 只撤销保存点之后的改动，事务继续
INSERT INTO users (id, name) VALUES (3, 'c');
COMMIT;
```

`ROLLBACK TO` 只回滚到保存点，**事务本身继续有效** —— 这与 `ROLLBACK` 不同，
后者会放弃整个事务。

| 语句 | 作用 |
| --- | --- |
| `SAVEPOINT <名字>` | 建立保存点 |
| `ROLLBACK TO [SAVEPOINT] <名字>` | 回滚到保存点，事务继续；该保存点保留可再次回滚 |
| `RELEASE SAVEPOINT <名字>` | 释放保存点（含其后建立的），**不还原数据** |

几条行为约定：

- 保存点只在事务内有效，`COMMIT` / `ROLLBACK` 时全部释放
- 回滚到外层保存点会一并丢弃其内层保存点（标准 SQL 行为）
- 同名保存点会覆盖旧的，它之后的保存点一并作废
- 保存点之后新建的表，回滚时会被删掉
- 自增计数器一并回退，回滚掉的号会被下次插入重用
- 名字不区分大小写，`ROLLBACK TO SAVEPOINT` 里的 `SAVEPOINT` 可以省略

> **引擎支持**：保存点需要引擎做行级快照。内置的 `Database` 引擎
> （`require('jsql-neo').Database`）完整支持；`JSQL`（wasm）与 `NativeJSQL`
> 的事务在 Rust 侧，目前还没有保存点 —— 那两个引擎上执行保存点语句会
> 明确报错，不会假装成功。

## 函数

### 字符串

```sql
SELECT UPPER('aB'), LOWER('aB');            -- 'AB'  'ab'
SELECT LENGTH('中文'), CHAR_LENGTH('中文');  -- 6  2（LENGTH/OCTET_LENGTH 是 UTF-8 字节数）
SELECT TRIM('  x  '), REVERSE('abc');       -- 'x'  'cba'
SELECT SUBSTRING('abcdef', 2, 2);           -- 'bc'
SELECT LEFT('abcdef', 3), RIGHT('abcdef', 3);  -- 'abc'  'def'
SELECT REPLACE('aXbXc', 'X', '-');          -- 'a-b-c'
SELECT INSTR('abcabc', 'b');                -- 2
SELECT LOCATE('b', 'abcabc');               -- 2
SELECT LPAD('7', 3, '0'), RPAD('7', 3, '0');   -- '007'  '700'
SELECT REPEAT('ab', 3), SPACE(3);           -- 'ababab'  '   '
SELECT ASCII('A'), CHAR(65);                -- 65  'A'
SELECT FIELD('b', 'a', 'b', 'c');           -- 2（找不到为 0）
SELECT ELT(2, 'a', 'b', 'c');               -- 'b'
SELECT CONCAT('a', 'b');                    -- 'ab'
SELECT CONCAT_WS('-', 'a', NULL, 'b');      -- 'a-b'（跳过 NULL）
```

**NULL 传播**：所有标量函数遇到 NULL 一律返回 NULL —— 包括 `CONCAT`
（`CONCAT('a', NULL)` 是 NULL，不是 `'a'`）。`CONCAT_WS` 是例外：它跳过
值为 NULL 的参数，但分隔符为 NULL 时整体返回 NULL。

### 数值

```sql
SELECT ABS(-7), SIGN(-5);                   -- 7  -1
SELECT ROUND(2.5), ROUND(2.345, 2);         -- 3  2.35
SELECT CEIL(2.1), FLOOR(2.9);               -- 3  2
SELECT TRUNCATE(2.789, 2);                  -- 2.78（截断，不四舍五入）
SELECT MOD(7, 3), POWER(2, 10), SQRT(16);   -- 1  1024  4
```

位运算（`&` `|` `^` `<<` `>>` `~`）与 MySQL 对齐：

- 操作数按 **64 位无符号整数**处理（负数按补码转换，如 `-1 << 1` =
  `18446744073709551614`）；小数部分四舍五入到整数。
- **移位量截断为整数**（`1 << 1.9` = `1 << 1` = 2；`8 >> 1.9` = 4）。
- 移位量 `< 0` 或 `>= 64` 结果为 `0`（`1 << 64` = 0）；移位结果按无符号
  64 位回绕。
- 结果超过 `2^53` 时保留精确值并以字符串返回（`1 << 63` 得到
  `'9223372036854775808'`），不会像 `Math.pow` 那样丢精度。

```sql
SELECT 1 << 1.9, 8 >> 1.9;      -- 2  4
SELECT 1 << 63;                 -- '9223372036854775808'（精确）
SELECT 1 << 64, 1 << -1;        -- 0  0
SELECT 12 & 10, 12 | 10, 12 ^ 10;  -- 8  14  6
```

### NULL 处理

```sql
SELECT COALESCE(NULL, NULL, 3);   -- 3；全为 NULL 时返回 NULL
SELECT IFNULL(NULL, 5);           -- 5
SELECT NULLIF(1, 1);              -- NULL
SELECT GREATEST(3, 1, 2);         -- 3
SELECT LEAST(3, 1, 2);            -- 1
```

`GREATEST` / `LEAST` 任一参数为 NULL 即返回 NULL（MySQL 语义）。
`COALESCE` 全部取不到值时返回 NULL，不会返回 `undefined`。

### 日期

```sql
SELECT YEAR('2026-03-04'), MONTH('2026-03-04'), DAY('2026-03-04');  -- 2026 3 4
SELECT DATEDIFF('2026-03-10', '2026-03-04');                        -- 6
SELECT DATE_ADD('2026-01-31', INTERVAL 1 MONTH);                    -- '2026-02-28'
SELECT LAST_DAY('2026-02-10');                                      -- '2026-02-28'
SELECT DATE_FORMAT('2026-03-04', '%Y/%m/%d');                       -- '2026/03/04'
SELECT TIMESTAMPDIFF(HOUR, '2026-01-01 00:00:00', '2026-01-01 05:00:00');  -- 5
```

### JSON

```sql
SELECT JSON_EXTRACT('{"a":{"b":2}}', '$.a.b');   -- 2
SELECT JSON_UNQUOTE('"hi"');                     -- 'hi'
SELECT JSON_TYPE('{"a":1}');                     -- 'OBJECT'
SELECT JSON_DEPTH('{"a":1}');                    -- 2 (MySQL：标量/空容器 1，全标量容器 2)
SELECT JSON_VALID('{bad');                       -- 0
SELECT JSON_ARRAY_LENGTH('[1,2,3]');             -- 3
```

### 日期/时间互转（MySQL 兼容）

```sql
SELECT TO_DAYS('1970-01-01');                -- 719528
SELECT FROM_DAYS(719528);                    -- '1970-01-01'
SELECT TO_SECONDS('1970-01-01 01:02:03');   -- 62167222923
SELECT TIME_TO_SEC('12:30:45');              -- 45045
SELECT SEC_TO_TIME(45045);                   -- '12:30:45'
```

基准与不带时区标记的日期字面量一致（UTC 墙上时间）。`TIME_TO_SEC` /
`SEC_TO_TIME` 支持负值与超过 24 小时的时间量。

### 进制 / 字符串 / IP / 位图工具函数

```sql
SELECT BIT_LENGTH('abc');                     -- 24
SELECT BIN(10), OCT(10), HEX(255);           -- '1010', '12', 'FF'
SELECT UNHEX(HEX('hello'));                  -- 'hello'
SELECT CONV('A', 16, 2);                     -- '1010'（2~36 进制）
SELECT QUOTE('abc');                         -- "'abc'"
SELECT FIND_IN_SET('b', 'a,b,c');            -- 2（1-based，精确匹配）
SELECT INSERT('abcdef', 2, 3, 'XY');        -- 'aXYef'（1-based）
SELECT FORMAT(1234.567, 2);                  -- '1,234.57'
SELECT CRC32('abc');                         -- 891568578
SELECT INET_ATON('127.0.0.1');              -- 2130706433
SELECT INET_NTOA(2130706433);               -- '127.0.0.1'
SELECT MAKE_SET(5, 'a', 'b', 'c');          -- 'a,c'
SELECT EXPORT_SET(5, 'Y', 'N', ',', 8);     -- 'Y,N,Y,N,N,N,N,N'
SELECT SOUNDEX('Hello');                     -- 'H400'
```

`UNHEX` 遇奇数长度或非十六进制字符返回 NULL；`CONV` 支持非负数与 2~36
进制；`INET_ATON` 对非法段返回 NULL。

`UNHEX` 返回的是**二进制字符串**（内部按原始字节保存，不是按 UTF-8
重新编码的文本），因此 `HEX` / `LENGTH` / `BIT_LENGTH` / `CHAR_LENGTH`
都按字节处理，对任意字节（含 `0x00`–`0xFF`）都能无损往返：

```sql
SELECT HEX(UNHEX('DEADBEEF'));   -- 'DEADBEEF'
SELECT LENGTH(UNHEX('DEADBEEF')), BIT_LENGTH(UNHEX('DEADBEEF'));  -- 4  32
SELECT HEX(UNHEX('80'));         -- '80'（不会被 UTF-8 放大成 'C280'）
```

`->` / `->>` 同时支持两种路径写法：

```sql
-- JSONPath（MySQL 风格）
SELECT d->>'$.name' FROM t;        -- 取文本
SELECT d->'$.addr.city' FROM t;    -- 取原值
SELECT d->>'$.arr[1]' FROM t;      -- 数组下标

-- 纯键名（Postgres 风格），可链式
SELECT d->>'name' FROM t;
SELECT d->'addr'->>'city' FROM t;
```

### 条件与比较

`IN` 遵循三值逻辑：列表里含 NULL 时，**只要有一个元素匹配就成立**；
没匹配上才是 UNKNOWN（在 `WHERE` 里被过滤掉）。

```sql
SELECT 10 IN (10, NULL);      -- 1（TRUE）
SELECT 99 IN (10, NULL);      -- NULL（UNKNOWN）
SELECT 99 NOT IN (10, NULL);  -- NULL（UNKNOWN，所以 WHERE 里一行都不返回）
```

## 索引

```sql
CREATE INDEX idx_name ON users(name);
CREATE UNIQUE INDEX idx_email ON users(email);
CREATE INDEX idx_composite ON orders(user_id, created_at);
DROP INDEX idx_name ON users;
```

> 索引只按列升序建立，不支持 `(col DESC)`，也不支持 `USE INDEX` /
> `FORCE INDEX` 提示；查询计划由优化器自动选择，可用
> `EXPLAIN SELECT ...` 查看。

详见完整 [README.md](../README.md)。
