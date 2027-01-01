# MySQL Protocol Support

> Corresponding version **v6.11.7**.

jsql-neo has built-in MySQL 4.1+ protocol compatibility; MySQL clients can connect directly without any modification.

## Supported clients

| Client | Type | Status |
|---|---|---|
| `mysql2` (npm) | Node.js driver | ✅ fully supported (including Promise API) |
| `mysql` (npm) | Node.js driver | ✅ fully supported |
| Sequelize | ORM | ✅ (mysql dialect) |
| Knex | query builder | ✅ (mysql2 dialect) |
| TypeORM | ORM | ✅ |
| Prisma | ORM | ✅ |
| phpMyAdmin | Web GUI | ✅ |
| HeidiSQL / DBeaver / Navicat | GUI | ✅ |
| mysql CLI | CLI | ✅ |

```js
const mysql = require('mysql2/promise');
const conn = await mysql.createConnection({
  host: '127.0.0.1', port: 3306, user: 'root', database: 'app',
});
const [rows] = await conn.query('SELECT * FROM users WHERE age > ?', [25]);
await conn.end();
```

## Handshake and authentication

- Protocol: MySQL 4.1+ handshake (the server greeting includes version, thread id, auth plugin)
- Auth plugin: `mysql_native_password` (SHA-1 challenge-response)
- `auth: { user: { password, databases } }` — `databases` supports `'*'` or a list
- `noAuth: true` skips authentication (development environments only)

```js
const { createMysqlServer } = require('jsql-neo');

createMysqlServer({
  port: 3306,
  auth: {
    admin:    { password: 'admin123', databases: ['*'] },
    readonly: { password: 'ro123',    databases: ['app'] },
  },
});
```

Failed authentication returns the standard error: `Access denied for user 'x'@'...' (using password: YES)`.

## System variables and metadata tables

The server responds to system probes sent by ORMs and GUI tools when connecting:

- `SELECT VERSION()` → `8.0.0-jsql-neo` (the version number is fixed and does not change with package.json)
- System variables: `@@version`, `@@version_comment`, …
- `SHOW DATABASES / SHOW TABLES / SHOW COLUMNS / SHOW CREATE TABLE`
- `information_schema.tables / columns / statistics`
- `mysql.user` (internal authentication metadata)

```sql
SHOW DATABASES;
SHOW TABLES;
SHOW CREATE TABLE users;
SELECT TABLE_NAME, TABLE_ROWS FROM information_schema.tables WHERE TABLE_SCHEMA = 'app';
```

## MySQL-specific syntax

| Syntax | Description | Example |
|---|---|---|
| `AUTO_INCREMENT` | Auto-increment primary key (starts at 1, step 1) | `id INT PRIMARY KEY AUTO_INCREMENT` |
| `ON DUPLICATE KEY UPDATE` | Update on conflict | `INSERT ... ON DUPLICATE KEY UPDATE cnt = cnt + 1` |
| `INSERT IGNORE` | Ignore conflicts | `INSERT IGNORE INTO t VALUES (...)` |
| `REPLACE INTO` | Delete then insert on conflict | `REPLACE INTO t VALUES (...)` |
| `LIMIT off, n` | MySQL pagination syntax | `SELECT ... LIMIT 20, 40` |
| Backtick identifiers | `` `column` `` | `` SELECT `name` FROM `users` `` |
| Multi-statement batching | Semicolon-separated batch statements | `CREATE TABLE ...; INSERT ...; SELECT ...` |
| `IFNULL` / `GROUP_CONCAT` | MySQL-style functions | `SELECT GROUP_CONCAT(name) FROM users` |

## JSON columns and parameter binding

- **Writes must be valid JSON text.** When binding parameters with `mysql2`'s `query(sql, values)` / `execute(sql, values)`, the driver's parameter escaping turns JS objects into the string `'[object Object]'` (the server then replies `1292` for invalid JSON). Call `JSON.stringify(obj)` first before passing it as a parameter, or write a JSON string literal directly; for example, `conn.query('INSERT INTO t (js) VALUES (?)', [JSON.stringify({ name: 'A', n: 3 })])`.
- **Read-back semantics.** The server returns JSON text with the `JSON` column type, and `mysql2` parses it into a JS object by default (standard MySQL 8 behavior); if you need the raw text, pass `jsonStrings: true` in the connection config. So the write side is a "JSON text string" and the read-back is a "JS object", which is consistent with the server's direct API (`executeSQL(..., [{ name: 'A' }])` is serialized to JSON before storing); differences in driver escaping no longer cause false `1292` reports.

## FAQ

**Q: Do MySQL clients wait about 200ms before the handshake?**

A: `jsql serve` uses multi-protocol sniffing by default: for MySQL clients that do not proactively send bytes after connecting, it has to wait for `sniffTimeout` (default 200ms) before routing per `idleProtocol` and sending the greeting. Use `--mysql-only` or `createMysqlServer` to switch to single-protocol mode for an immediate response; the default behavior can also be tuned via `idleProtocol` / `sniffTimeout`.

**Q: Do Sequelize/TypeORM queries against `information_schema` return empty?**

A: Tables must exist first before real metadata is returned. Use `SHOW TABLES` to confirm table state.

**Q: Are stored procedures supported?**

A: No. `CREATE PROCEDURE` and triggers are rejected with a clear error (security policy). Views (VIEW) are supported.
