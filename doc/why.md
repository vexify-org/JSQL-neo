# Why JSQL-NEO

> Applies to **v6.12.0**.

## Project Overview

JSQL-NEO is an embedded database with a core engine written in Rust, supporting **MySQL, PostgreSQL, MongoDB, and Redis** protocols. It ships as a single npm package with zero runtime dependencies in the core engine (only CLI argument parsing in the whole package uses `@vexify-org/yaggs`), and runs both natively (Native) and in the browser (WASM).

## Why Choose JSQL-NEO?

Most embedded databases force you to choose among three things:

- **Native speed** (Native performance)
- **Portability** (WASM browser execution)
- **Familiar protocols** (compatibility with existing tool ecosystems)

JSQL-NEO gives you all three:

| Dimension | JSQL-NEO | better-sqlite3 | sql.js (WASM) | LevelDB | local redis/mongo |
|---|---|---|---|---|---|
| Native speed (Rust N-API) | ✅ | ✅ | ❌ | ✅ | ✅ |
| Browser execution (WASM) | ✅ | ❌ | ✅ | ❌ | ❌ |
| Zero runtime dependencies | ✅ (core) | ✅ | ✅ | ✅ | ❌ |
| MySQL protocol | ✅ | ❌ | ❌ | ❌ | ❌ |
| PostgreSQL protocol | ✅ | ❌ | ❌ | ❌ | ❌ |
| MongoDB Wire Protocol | ✅ | ❌ | ❌ | ❌ | ❌ |
| Redis RESP2 | ✅ | ❌ | ❌ | ❌ | ❌ |
| One port, all protocols | ✅ | ❌ | ❌ | ❌ | ❌ |
| Interactive TUI | ✅ | ❌ | ❌ | ❌ | ❌ |

Key highlights:

- **One engine, three forms** — `native` (Rust N-API, `NativeJSQL`), `wasm` (the same Rust core compiled to WebAssembly, `JSQL`), `js` (pure JS implementation, `Database`). All three are functionally equivalent, **but there is no automatic fallback**: which one you get is determined by the entry point (`NativeJSQL` / `JSQL` / `Database`), and there is no `engine` constructor option.
  Prebuilt `.node` binaries cover only Linux x64 (glibc / musl), macOS arm64 / x64, and Windows x64 / arm64; on other platforms `require('./lib/native_client')` **does not throw at load time** and instead prints a stub warning, throwing `NATIVE_UNAVAILABLE` only when a native method is actually called. If you need an environment without native support, explicitly use `require('jsql-neo').Database` (pure JS) or `JSQL` (WASM).
- **A Wire Protocol stack, not a simulator** — hand-written MySQL 4.1+, PostgreSQL Wire Protocol v3 (SCRAM-SHA-256), MongoDB OP_MSG/OP_QUERY, and Redis RESP2.
  Since v6.5.1, a single-port `jsql serve` can sniff the first packet to serve all four clients at once, and the MongoDB official driver's handshake and `insertMany` are working end to end; the MySQL path has the longest validation history, while PG / Redis / Mongo also have end-to-end tests (`test/multiprotocol.test.js`) but are still newer paths compared with MySQL.
- **One port, four protocols** — `jsql serve --port 3306` starts the `lib/multiserver.js` sniffing gateway by default, where MySQL / PostgreSQL / MongoDB / Redis clients share one port and read/write the same `Database` (Redis uses its own key namespace); `--mysql-only` falls back to serving MySQL only. You can also wire it up in code with `createMultiServer(...)`.
- **Full SQL** — DDL/DML, JOIN, subqueries, transactions with savepoints, views, indexes, constraints, 89 scalar functions, window functions, and basic CTE support.
- **Document semantics** — MongoDB-style operators (`$gt`, `$regex`, `$elemMatch`, etc.) and aggregation pipelines (`$match`, `$group`, `$sort`, etc.).
- **KV semantics** — five Redis data types, TTL, and snapshot persistence.
- **Zero-dependency TUI** — full line editing, persistent history, completion, and CJK-friendly tables.
- **Migration tools** — import `mysqldump` output, export/import JSON and CSV.

## Feature Overview

### Multi-protocol server (core feature)

```
┌───────────────────────────────────────────────────────────────┐
│                    jsql serve --port 3306                       │
│                     (single TCP port)                          │
│                                                                │
│  mysql2 ──┐                                                   │
│  Sequelize┤                                                   │
│  psql     ─┤   ┌─────────────────────────────────┐            │
│  pgAdmin   ─┤──►│  protocol sniffing (first bytes)│            │
│  mongosh   ─┤   └─────────────────────────────────┘            │
│  Compass    ─┤       │        │        │        │             │
│  ioredis    ─┤       ▼        ▼        ▼        ▼             │
│  redis-cli  ─┘   ┌──────┐ ┌──────┐ ┌──────┐ ┌──────┐         │
│                   │ MySQL│ │ PG   │ │ Mongo│ │ Redis│         │
│                   └──────┘ └──────┘ └──────┘ └──────┘         │
│                       └───────┬───────┘                       │
│                               ▼                               │
│                      ┌─────────────────┐                     │
│                      │  shared engine  │                     │
│                      │  (one data dir) │                     │
│                      └─────────────────┘                     │
└───────────────────────────────────────────────────────────────┘
```

Write with `psql`, read with `mysql2`, query with `mongosh`, cache with `redis-cli` — **same port, same data**.

### Four semantics, one engine

| Semantics | Features |
|---|---|
| MySQL semantics | `AUTO_INCREMENT`, `ON DUPLICATE KEY UPDATE`, `information_schema`, `SHOW` |
| PostgreSQL semantics | `SERIAL`, `ILIKE`, `ON CONFLICT`, JSONB, `RETURNING`, prepared statements |
| MongoDB semantics | Operators, `updateOne`/`deleteMany`, aggregation pipelines |
| Redis semantics | 5 data types, TTL, snapshot persistence |

### Runtime forms

| Form | Entry point | Use cases |
|---|---|---|
| Embedded (memory) | `new Database(':memory:')` | Tests, caching |
| Embedded (disk) | `new Database('./data/db')` | Single-process applications |
| Server (4 protocols) | `createMultiServer(...)` / `jsql serve` | Multiple clients, microservices |
| Browser (WASM) | `JSQL` (lib/wasm_client) | In-browser queries |
| Interactive terminal | `jsql tui` | Manual management, debugging |
