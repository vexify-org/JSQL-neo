# SQL Reference

> Applies to **v6.11.7**.
>
> Safety note: `executeSQL` safety mode (enabled by default) allows only a **single** statement and rejects
> `DROP TABLE` / `DROP INDEX`, as well as `TRUNCATE` / `DELETE` / `UPDATE`
> without a WHERE clause (including `WITH ... DELETE`). To perform writes, pass
> `{ allowWrites: true }` (only allows explicit index / ordinary write DDL such as `DROP INDEX`; full-table `UPDATE`/`DELETE` without WHERE, `TRUNCATE`, and `DROP TABLE` are still blocked by the destructive guard), or `{ safety: false }` to turn off all safety checks. The protocol server allows writes by default.

## DDL

```sql
-- Create table
CREATE TABLE users (
  id INT PRIMARY KEY AUTO_INCREMENT,
  name TEXT NOT NULL,
  email TEXT UNIQUE,
  age INT DEFAULT 0,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- Create table (with indexes)
CREATE TABLE orders (
  id INT PRIMARY KEY,
  user_id INT,
  total DECIMAL(10,2)
);
CREATE INDEX idx_user ON orders(user_id);
CREATE UNIQUE INDEX idx_email ON orders(email);

-- Alter table
ALTER TABLE users ADD COLUMN phone TEXT;
ALTER TABLE users RENAME COLUMN phone TO mobile;
ALTER TABLE users DROP COLUMN mobile;
ALTER TABLE orders DROP INDEX idx_user;
ALTER TABLE users RENAME TO people;

-- Truncate / drop
TRUNCATE TABLE people;
DROP TABLE IF EXISTS people;
DROP TABLE IF EXISTS orders;
```

### Identifiers and Reserved Words

Keywords that are **non-reserved** in MySQL can be used directly as table/column names without backticks:

```sql
CREATE TABLE events (
  id INT PRIMARY KEY,
  date DATE,          -- date / text / count / engine / first / after …
  text TEXT,          -- none of these are reserved words
  count INT
);
SELECT date, count FROM events WHERE date = '2026-01-01';
```

True reserved words (`key` / `order` / `group` / `index` / `column` / `table` /
`case` / `when` / `end` / `select` / `from` …) still require backticks:

```sql
CREATE TABLE t (`key` TEXT, `order` INT);
SELECT `key`, `order` FROM t;
```

> Identifiers are case-sensitive: if you create `myCol`, you must write `myCol`; writing `mycol` yields no value.

### Date and Fixed-Point Result Semantics

- `TIMESTAMP` columns are stored internally as UTC epoch seconds, but the values read back by `SELECT` are UTC wall-clock time strings consistent with `DATE`/`DATETIME`/`NOW()` (`YYYY-MM-DD HH:MM:SS`; `TIMESTAMP(n)` keeps sub-second precision as `.mmm`), without exposing the internal epoch; when you need the epoch, use `UNIX_TIMESTAMP(col)` explicitly.
- `DECIMAL(p,s)` columns always output fractional digits at scale `s` (for example, `DECIMAL(10,2)` reads back `'11.00'`, `'3.50'`); aggregates such as `SUM`/`AVG` sum exactly using decimal fixed-point arithmetic, so binary floating-point tails like `24.509999999999998` no longer appear.

## DML

```sql
-- Insert
INSERT INTO users (name, age) VALUES ('Alice', 30);
INSERT INTO users (name) VALUES ('Bob'), ('Carol');
INSERT INTO users (name, age) VALUES ('Dave', 25);

-- Update
UPDATE users SET age = 31 WHERE id = 1;
UPDATE users SET age = age + 1 WHERE name = 'Alice';

-- Delete
DELETE FROM users WHERE id = 2;
DELETE FROM users WHERE age < 18;
```

## Queries

```sql
-- Basic queries
SELECT * FROM users WHERE age >= 18 ORDER BY name LIMIT 10;
SELECT id, name, email FROM users WHERE id > 5;

-- Aggregation
SELECT COUNT(*) AS total, AVG(age), SUM(salary), MAX(age), MIN(age) FROM users;
SELECT status, COUNT(*) FROM users GROUP BY status HAVING COUNT(*) > 1;

-- Conditions
SELECT * FROM users WHERE name LIKE 'A%';
SELECT * FROM users WHERE id IN (1, 2, 3);
SELECT * FROM users WHERE age BETWEEN 18 AND 65;
```

## Advanced

```sql
-- JOIN
SELECT u.name, o.total FROM users u JOIN orders o ON u.id = o.user_id;
SELECT * FROM t1 LEFT JOIN t2 ON t1.id = t2.t1_id;

-- Subqueries
SELECT * FROM users WHERE id IN (SELECT user_id FROM orders WHERE total > 100);

-- CTE (common table expression)
WITH active_users AS (
  SELECT * FROM users WHERE status = 'active'
)
SELECT * FROM active_users WHERE age > 30;

-- Recursive CTE
WITH RECURSIVE cnt(x) AS (
  SELECT 1 UNION ALL SELECT x + 1 FROM cnt WHERE x < 10
)
SELECT x FROM cnt;

-- Window functions
SELECT name, salary,
  RANK() OVER (ORDER BY salary DESC) as rank,
  AVG(salary) OVER (PARTITION BY dept) as dept_avg
FROM employees;

-- JSON
SELECT json_extract(data, '$.name') FROM t;
SELECT data->>'$.name' FROM t;
```

## Transactions and Savepoints

```sql
BEGIN;
INSERT INTO users (id, name) VALUES (1, 'a');

SAVEPOINT after_first;      -- record a rollback point
INSERT INTO users (id, name) VALUES (2, 'b');
UPDATE users SET name = 'B' WHERE id = 1;

ROLLBACK TO SAVEPOINT after_first;   -- undo only changes after the savepoint; the transaction continues
INSERT INTO users (id, name) VALUES (3, 'c');
COMMIT;
```

`ROLLBACK TO` only rolls back to the savepoint, and **the transaction itself remains active** — this differs from `ROLLBACK`,
which discards the entire transaction.

| Statement | Effect |
| --- | --- |
| `SAVEPOINT <name>` | Create a savepoint |
| `ROLLBACK TO [SAVEPOINT] <name>` | Roll back to the savepoint; the transaction continues, and the savepoint remains available for another rollback |
| `RELEASE SAVEPOINT <name>` | Release the savepoint (and any created after it), **without restoring data** |

A few behavioral conventions:

- Savepoints are valid only inside a transaction; all of them are released on `COMMIT` / `ROLLBACK`
- Rolling back to an outer savepoint also discards the inner savepoints created after it (standard SQL behavior)
- A savepoint with the same name overwrites the older one, and savepoints created after that older one are invalidated too
- Tables created after a savepoint are dropped when rolling back to it
- The auto-increment counter is rolled back as well, so rolled-back numbers are reused by the next insert
- Names are case-insensitive, and `SAVEPOINT` in `ROLLBACK TO SAVEPOINT` may be omitted

> **Engine support**: savepoints require the engine to take row-level snapshots. The built-in `Database` engine
> (`require('jsql-neo').Database`) supports them fully; the transactions of `JSQL` (wasm) and `NativeJSQL`
> live on the Rust side and do not support savepoints yet — running savepoint statements on those two engines
> raises an explicit error instead of pretending to succeed.

## Functions

### String

```sql
SELECT UPPER('aB'), LOWER('aB');            -- 'AB'  'ab'
SELECT LENGTH('€€'), CHAR_LENGTH('€€');  -- 6  2 (LENGTH/OCTET_LENGTH is the UTF-8 byte count)
SELECT TRIM('  x  '), REVERSE('abc');       -- 'x'  'cba'
SELECT SUBSTRING('abcdef', 2, 2);           -- 'bc'
SELECT LEFT('abcdef', 3), RIGHT('abcdef', 3);  -- 'abc'  'def'
SELECT REPLACE('aXbXc', 'X', '-');          -- 'a-b-c'
SELECT INSTR('abcabc', 'b');                -- 2
SELECT LOCATE('b', 'abcabc');               -- 2
SELECT LPAD('7', 3, '0'), RPAD('7', 3, '0');   -- '007'  '700'
SELECT REPEAT('ab', 3), SPACE(3);           -- 'ababab'  '   '
SELECT ASCII('A'), CHAR(65);                -- 65  'A'
SELECT FIELD('b', 'a', 'b', 'c');           -- 2 (0 when not found)
SELECT ELT(2, 'a', 'b', 'c');               -- 'b'
SELECT CONCAT('a', 'b');                    -- 'ab'
SELECT CONCAT_WS('-', 'a', NULL, 'b');      -- 'a-b' (skips NULL)
```

**NULL propagation**: every scalar function returns NULL when given NULL — including `CONCAT`
(`CONCAT('a', NULL)` is NULL, not `'a'`). `CONCAT_WS` is the exception: it skips arguments
whose value is NULL, but returns NULL as a whole when the separator is NULL.

### Numeric

```sql
SELECT ABS(-7), SIGN(-5);                   -- 7  -1
SELECT ROUND(2.5), ROUND(2.345, 2);         -- 3  2.35
SELECT CEIL(2.1), FLOOR(2.9);               -- 3  2
SELECT TRUNCATE(2.789, 2);                  -- 2.78 (truncates, no rounding)
SELECT MOD(7, 3), POWER(2, 10), SQRT(16);   -- 1  1024  4
```

Bitwise operators (`&` `|` `^` `<<` `>>` `~`) align with MySQL:

- Operands are treated as **64-bit unsigned integers** (negatives are converted via two's complement, e.g. `-1 << 1` =
  `18446744073709551614`); fractional parts are rounded to integers.
- **Shift amounts are truncated to integers** (`1 << 1.9` = `1 << 1` = 2; `8 >> 1.9` = 4).
- A shift amount `< 0` or `>= 64` yields `0` (`1 << 64` = 0); shift results wrap around as unsigned
  64-bit values.
- When the result exceeds `2^53`, the exact value is kept and returned as a string (`1 << 63` yields
  `'9223372036854775808'`), instead of losing precision like `Math.pow` does.

```sql
SELECT 1 << 1.9, 8 >> 1.9;      -- 2  4
SELECT 1 << 63;                 -- '9223372036854775808' (exact)
SELECT 1 << 64, 1 << -1;        -- 0  0
SELECT 12 & 10, 12 | 10, 12 ^ 10;  -- 8  14  6
```

### NULL Handling

```sql
SELECT COALESCE(NULL, NULL, 3);   -- 3; returns NULL when all arguments are NULL
SELECT IFNULL(NULL, 5);           -- 5
SELECT NULLIF(1, 1);              -- NULL
SELECT GREATEST(3, 1, 2);         -- 3
SELECT LEAST(3, 1, 2);            -- 1
```

`GREATEST` / `LEAST` return NULL if any argument is NULL (MySQL semantics).
`COALESCE` returns NULL when none of the values can be obtained, rather than `undefined`.

### Date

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
SELECT JSON_DEPTH('{"a":1}');                    -- 2 (MySQL: scalar/empty container 1, all-scalar container 2)
SELECT JSON_VALID('{bad');                       -- 0
SELECT JSON_ARRAY_LENGTH('[1,2,3]');             -- 3
```

### Date/Time Conversions (MySQL-compatible)

```sql
SELECT TO_DAYS('1970-01-01');                -- 719528
SELECT FROM_DAYS(719528);                    -- '1970-01-01'
SELECT TO_SECONDS('1970-01-01 01:02:03');   -- 62167222923
SELECT TIME_TO_SEC('12:30:45');              -- 45045
SELECT SEC_TO_TIME(45045);                   -- '12:30:45'
```

The baseline matches date literals without a time zone marker (UTC wall-clock time). `TIME_TO_SEC` /
`SEC_TO_TIME` support negative values and time amounts beyond 24 hours.

### Base Conversion / String / IP / Bitmap Utility Functions

```sql
SELECT BIT_LENGTH('abc');                     -- 24
SELECT BIN(10), OCT(10), HEX(255);           -- '1010', '12', 'FF'
SELECT UNHEX(HEX('hello'));                  -- 'hello'
SELECT CONV('A', 16, 2);                     -- '1010' (bases 2~36)
SELECT QUOTE('abc');                         -- "'abc'"
SELECT FIND_IN_SET('b', 'a,b,c');            -- 2 (1-based, exact match)
SELECT INSERT('abcdef', 2, 3, 'XY');        -- 'aXYef' (1-based)
SELECT FORMAT(1234.567, 2);                  -- '1,234.57'
SELECT CRC32('abc');                         -- 891568578
SELECT INET_ATON('127.0.0.1');              -- 2130706433
SELECT INET_NTOA(2130706433);               -- '127.0.0.1'
SELECT MAKE_SET(5, 'a', 'b', 'c');          -- 'a,c'
SELECT EXPORT_SET(5, 'Y', 'N', ',', 8);     -- 'Y,N,Y,N,N,N,N,N'
SELECT SOUNDEX('Hello');                     -- 'H400'
```

`UNHEX` returns NULL for odd-length input or non-hexadecimal characters; `CONV` supports non-negative
numbers and bases 2~36; `INET_ATON` returns NULL for illegal segments.

`UNHEX` returns a **binary string** (stored internally as raw bytes, not text re-encoded as UTF-8),
so `HEX` / `LENGTH` / `BIT_LENGTH` / `CHAR_LENGTH` all operate on bytes and can round-trip any byte
value (including `0x00`–`0xFF`) losslessly:

```sql
SELECT HEX(UNHEX('DEADBEEF'));   -- 'DEADBEEF'
SELECT LENGTH(UNHEX('DEADBEEF')), BIT_LENGTH(UNHEX('DEADBEEF'));  -- 4  32
SELECT HEX(UNHEX('80'));         -- '80' (not widened to 'C280' by UTF-8)
```

`->` / `->>` support both path syntaxes:

```sql
-- JSONPath (MySQL style)
SELECT d->>'$.name' FROM t;        -- extract text
SELECT d->'$.addr.city' FROM t;    -- extract the original value
SELECT d->>'$.arr[1]' FROM t;      -- array index

-- Plain key names (Postgres style), chainable
SELECT d->>'name' FROM t;
SELECT d->'addr'->>'city' FROM t;
```

### Vector

```sql
SELECT VECTOR_DISTANCE('[1,0,0]', '[0,1,0]', 'cosine');   -- 1
SELECT VECTOR_DISTANCE('[0,0]', '[3,4]', 'l2');           -- 5
SELECT VECTOR_DISTANCE('[1,2]', '[3,4]', 'inner');        -- -(1*3+2*4) = -11 (lower = closer)
SELECT COSINE_SIMILARITY('[1,0]', '[1,1]');               -- 0.7071067811865475
SELECT L2_DISTANCE('[0,0]', '[3,4]');                     -- 5
SELECT VECTOR_NORM('[3,4]');                              -- 5
SELECT VECTOR_DIMS('[1,2,3]');                            -- 3
```

`VECTOR(n)` columns accept a JSON array string (`'[0.1,0.2,0.3]'`) or a JS array on insert/update;
dimension and finiteness are validated. See [vector-search.md](vector-search.md).

### Conditionals and Comparisons

`IN` follows three-valued logic: when the list contains NULL, **the result is true as soon as one element matches**;
only when nothing matches is it UNKNOWN (which `WHERE` filters out).

```sql
SELECT 10 IN (10, NULL);      -- 1 (TRUE)
SELECT 99 IN (10, NULL);      -- NULL (UNKNOWN)
SELECT 99 NOT IN (10, NULL);  -- NULL (UNKNOWN, so WHERE returns no rows at all)
```

## Indexes

```sql
CREATE INDEX idx_name ON users(name);
CREATE UNIQUE INDEX idx_email ON users(email);
CREATE INDEX idx_composite ON orders(user_id, created_at);
DROP INDEX idx_name ON users;
```

> Indexes are built in ascending column order only; `(col DESC)` is not supported, nor are `USE INDEX` /
> `FORCE INDEX` hints. The query plan is chosen automatically by the optimizer and can be inspected with
> `EXPLAIN SELECT ...`.

See the full [README.md](../README.md) for details.
