# PostgreSQL Protocol Support

> Corresponding version **v6.11.7**.

## Supported clients

`pg` (node-postgres), `psql`, pgAdmin 4, DBeaver, TypeORM (postgres dialect), Prisma, Knex, PostgREST, etc.

```js
const { Client } = require('pg');
const client = new Client({ host: '127.0.0.1', port: 5432, user: 'root', database: 'app' });
await client.connect();
const res = await client.query('SELECT * FROM users WHERE age > $1', [25]);
await client.end();
```

## Authentication (SCRAM-SHA-256)

Full **SCRAM-SHA-256** challenge-response authentication (RFC 5802):

1. The client sends `SASLInitialResponse` (username + client-first-message)
2. The server replies `SASLContinue` (server-first-message: salt + iteration count, i=4096)
3. The client sends `SASLResponse` (client-final-message containing the Proof)
4. The server verifies the Proof and sends `AuthenticationOk`

Plaintext password authentication and noAuth mode are also supported. `psql` and `pg` use SCRAM by default, with no extra configuration needed.

```js
const { createPgServer } = require('jsql-neo');

createPgServer({
  port: 5432,
  auth: { 'jsql-admin': { password: 's3cret', databases: ['*'] } },
});
```

## Wire protocol v3 coverage

| Message | Direction | Description |
|---|---|---|
| StartupMessage | C→S | protocol 3.0, user/database |
| PasswordMessage / SASL | C→S | plaintext or SCRAM authentication |
| Query (`Q`) | C→S | simple query |
| Parse/Bind/Execute (`P`/`B`/`E`) | C→S | extended protocol (prepared statements) |
| Describe (`D`) | C→S | statement/portal description |
| Sync (`S`) / Flush (`H`) | C→S | synchronization |
| Terminate (`X`) | C→S | disconnect |
| AuthenticationOk (`R`) | S→C | authentication succeeded |
| RowDescription (`T`) | S→C | result column info |
| DataRow (`D`) | S→C | data row (text/binary format) |
| CommandComplete (`C`) | S→C | `SELECT n` / `INSERT 0 n` … |
| ReadyForQuery (`I`) | S→C | transaction status `I`/`T`/`E` |
| ErrorResponse (`E`) | S→C | error (with SQLSTATE) |
| NoticeResponse / ParameterStatus / BackendKeyData | S→C | notice / parameters / cancel key |

Supported features: extended protocol end to end (`$1, $2` parameters), binary result format codes, `INSERT ... RETURNING`, `ON CONFLICT DO NOTHING/UPDATE`, empty queries return `EmptyQueryResponse`, CancelRequest is recognized (ignored, the engine executes immediately).

## PostgreSQL-specific syntax

| Syntax | Example |
|---|---|
| `SERIAL` / `BIGSERIAL` auto-increment | `id SERIAL PRIMARY KEY` |
| `ILIKE` case-insensitive match | `WHERE name ILIKE '%alice%'` |
| `ON CONFLICT (col) DO UPDATE SET ...` | `EXCLUDED` is available |
| `ON CONFLICT (col) DO NOTHING` | ignore conflicts |
| `RETURNING *` | return affected rows |
| JSONB `->` / `->>` | `SELECT data->>'name' FROM users` |
| `$1, $2` placeholders | prepared statements |
| Double-quoted identifiers | `SELECT "Name" FROM t` |
| `::` type cast | `SELECT '5'::INT` |
| `EXTRACT` / `AGE` / `TO_CHAR` | date functions |

```sql
BEGIN;
CREATE TABLE IF NOT EXISTS accounts (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT UNIQUE NOT NULL,
  meta JSONB DEFAULT '{}'::jsonb
);
INSERT INTO accounts (name, email) VALUES ('Alice', 'a@x.com')
  ON CONFLICT (email) DO UPDATE SET meta = EXCLUDED.meta
  RETURNING *;
SELECT name, meta->>'plan' FROM accounts WHERE name ILIKE '%ali%';
COMMIT;
```

## SQLSTATE error mapping

| SQLSTATE | Meaning | Trigger scenario |
|---|---|---|
| `42P01` | undefined_table | table does not exist |
| `42703` | undefined_column | column does not exist |
| `23505` | unique_violation | unique key conflict |
| `23502` | not_null_violation | NOT NULL constraint violation |
| `23503` | foreign_key_violation | foreign key constraint violation |
| `22007` | invalid_datetime_format | invalid date format |
| `42601` | syntax_error | SQL syntax error |
| `23000` | integrity_constraint_violation | generic constraint violation |
| `3D000` | invalid_catalog_name | database does not exist |
| `00000` | successful_completion | execution succeeded |
| `28000` | invalid_authorization_specification | authentication failed |
| `28P01` | invalid_password | wrong password |

The mapping logic lives in `lib/pg_server.js` and decides by both error message and error code. Unmatched errors fall back to `XX000` / `42601` by default.

## FAQ

**Q: `psql` reports `no pg_hba.conf entry`?**

A: The server uses a built-in ACL rather than pg_hba.conf. Check the `auth` option or use `noAuth: true`.

**Q: Is the replication protocol / streaming subscriptions supported?**

A: No (`START_REPLICATION`, logical slots). Regular queries, transactions, and prepared statements all work normally.

**Q: `\dt` shows empty in psql?**

A: `\dt` relies on `pg_class` metadata; please use SQL directly:

```sql
SELECT * FROM information_schema.tables;
```

## Database-level statement restrictions

The built-in `Database` engine is a single-database instance. Executing `CREATE DATABASE` / `DROP DATABASE` over the PG protocol returns
SQLSTATE `0A000` (`feature_not_supported`), with an error message clearly stating that the engine does not support it; when multi-database management is needed, use
`jsql serve --data-dir` (MySQL/PG shared directory database) or the MySQL protocol path for `CREATE DATABASE`.
