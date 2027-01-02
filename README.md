# JSQL-NEO

> **The embedded SQL database for Node.js & the browser** — one Rust-powered engine that speaks
> MySQL, PostgreSQL, MongoDB, Redis and SQL, ships as native + WASM + pure JS, and runs **zero-dependency**.
> A drop-in-feeling **SQLite alternative** that also talks to your existing database clients.

> **v6.12.0** — stable release · [github.com/vexify-org/JSQL-neo](https://github.com/vexify-org/JSQL-neo) · [jsql-neo.js.org](https://jsql-neo.js.org) · [**Try it in the browser →**](https://jsql-neo.js.org/#play)

English · [中文](README.zh.md)

> 🎆 **2026 → 2027** — `COMMIT;` the old year, `BEGIN;` a new chapter · **Happy New Year!** 🥂

![Engines](https://img.shields.io/badge/engines-Native%20%7C%20WASM%20%7C%20Pure%20JS-7ee787)
![MySQL](https://img.shields.io/badge/protocol-MySQL%20compatible-1f6feb)
![PostgreSQL](https://img.shields.io/badge/protocol-PostgreSQL%20compatible-336791)
![Redis](https://img.shields.io/badge/protocol-Redis%20RESP2-f03c15)
![MongoDB](https://img.shields.io/badge/protocol-MongoDB%20Wire%20Protocol-589636)
![TUI](https://img.shields.io/badge/tui-zero--dependency-ff9800)
![ZERO](https://img.shields.io/badge/dependencies-ZERO-8957e5)
![WASM](https://img.shields.io/badge/runs%20in-Browser%20%28WASM%29-79c0ff)

**Trust badges:**

![npm](https://img.shields.io/npm/v/jsql-neo)
![npm downloads](https://img.shields.io/npm/dw/jsql-neo)
![CI](https://img.shields.io/github/actions/workflow/status/vexify-org/JSQL-neo/ci.yml?branch=main&label=CI)
![License](https://img.shields.io/github/license/vexify-org/JSQL-neo)
![Stars](https://img.shields.io/github/stars/vexify-org/JSQL-neo)

---

## How does it compare?

| | **JSQL-NEO** | SQLite (better-sqlite3) | LowDB | IndexedDB (browser) | DuckDB |
|---|---|---|---|---|---|
| **Pure JS / WASM** | ✅ Native + WASM + JS | ❌ native only | ✅ | ✅ (browser) | ❌ native |
| **Runs in browser** | ✅ | ❌ | ✅ | ✅ | ⚠️ via WASM |
| **Zero runtime deps** | ✅ | ✅ | ✅ | ✅ | ✅ |
| **SQL dialect** | MySQL + PostgreSQL + SQL | SQLite | none (JSON) | none (object store) | SQL (OLAP) |
| **Wire protocols** | MySQL + PostgreSQL + MongoDB + Redis | none | none | none | none |
| **Persist to disk** | ✅ (WAL + crash recovery) | ✅ | ✅ | ✅ | ✅ |

*JSQL-NEO is the only entry above that gives you a SQL database in the browser **and** lets your
familiar MySQL / PostgreSQL / MongoDB / Redis clients connect to the same engine on one port.*

---

## When not to use jsql-neo

JSQL-NEO is a single-process embedded engine, and it is young. It is a good fit for
local apps, tests, CLIs and prototypes — not for everything. Use something else when:

- **You need replication, failover or multi-node horizontal scaling** — there is no built-in replication; use PostgreSQL or MySQL.
- **You depend on the SQLite extension ecosystem or file format** (FTS5, R-Tree, virtual tables, opening an existing `.db` file) — use SQLite.
- **You have very large databases or many concurrent writers** — the engine is single-process and memory-first; use a server database.
- **You need a storage engine with years of production hardening** — JSQL-NEO is a young project; keep irreplaceable data in SQLite or PostgreSQL.
- **You want an OLAP engine for huge analytical datasets** — use DuckDB.

---

## Demo

![JSQL-NEO terminal demo](doc/demo.gif)

A real `jsql tui` session (v6.5.25): 64-bit integer precision, joins, NULL semantics,
and savepoint rollback — all in one in-memory engine, rendered on a dark background.

[MP4 version](doc/demo.mp4) · [asciinema recording](doc/demo.cast)

---

## 🚀 Quick Start

### One-line install

```bash
curl -fsSL https://jsql-neo.js.org/setup | bash
```

Or in PowerShell (Windows):

```powershell
irm https://jsql-neo.js.org/setup.ps1 | iex
```

### npm install

```bash
npm install jsql-neo
```

**JSQL-NEO** is a Rust-powered embedded database with a **single runtime dependency** (`@vexify-org/yaggs`, used only by the `jsql` CLI argument parser) — no native libs to compile, no system deps to install. It runs in Node.js, CLI, Web UI, and the browser (WASM).

- **Four wire protocols on one port** — `jsql serve` accepts MySQL, PostgreSQL, MongoDB and Redis clients; `mysql2`, `pg`, `mongodb` and `ioredis` connect directly
- **Nearly dependency-free** — only `@vexify-org/yaggs` (CLI arg parsing); no native libs to compile, no system deps to install
- **Three engines, same API** — `native` (Rust N-API), `wasm` (same Rust core), `js` (pure JS)
- **Prebuilt where it matters** — native addons for Linux x64 (glibc / musl), macOS arm64 / x64 and Windows x64 / arm64. On other platforms (including Linux ARM) simply use the pure-JS `Database` or WASM `JSQL` entry — same API, no native build required
- **O(1) primary-key lookups and updates** — hash index, no full-table scan; unindexed filters run in Rust

> **Wire protocols** — MySQL, PostgreSQL, MongoDB and Redis share a single listener
> (`jsql serve`, default port 3306). The server sniffs the first packet of each
> connection and hands it to the matching protocol handler. MySQL / PostgreSQL /
> MongoDB read the same `Database` engine (same tables), Redis keeps its own key
> namespace. Verified with `mysql2`, `pg`, `mongodb` (driver 7.x) and `ioredis`;
> pass `--mysql-only` to serve the MySQL protocol alone.

---

## Feature Overview

```
JSQL-NEO: MySQL + PostgreSQL + MongoDB + Redis + SQL
  One port, one engine, all protocols — Node.js / WASM / CLI / Web UI
```

| Feature | Detail |
|---|---|
| **Rust Core** | N-API native addon — O(1) primary-key point lookups, binary bulk inserts, Rust-side row filtering |
| **WASM Build** | Same engine runs in Node.js and any browser |
| **MySQL** | `mysql2`, Sequelize, Knex, TypeORM — just work |
| **PostgreSQL** | `pg`, `psql`, pgAdmin — SCRAM-SHA-256, JSONB, ILIKE |
| **MongoDB** | `mongodb`, mongosh, Compass — OP_MSG, BSON, aggregation |
| **Redis** | `ioredis`, `redis-cli` — all data types + TTL |
| **One Port** | Protocol sniffing routes all four clients to the same data |
| **Zero-Dep TUI** | `jsql tui` — line editing, history, Tab, CJK tables |
| **Web UI** | Management console + HTTP API with no frontend framework |
| **WASM** | Full engine in browser, no server needed |
| **Vector search** | `VECTOR(n)` column type, cosine/L2/inner-product distances, KNN via `ORDER BY … LIMIT` or `db.vectorSearch()` |

---

## Quick Start

### Install

```bash
npm install jsql-neo
```

### Three lines of code

```js
const { Database, executeSQL } = require('jsql-neo');

const db = new Database(':memory:');
await executeSQL(db, "CREATE TABLE users (id INT PRIMARY KEY AUTO_INCREMENT, name TEXT)");
await executeSQL(db, "INSERT INTO users (name) VALUES ('Alice')");
const { rows } = await executeSQL(db, "SELECT * FROM users");
console.log(rows); // [[1, 'Alice']]
db.stop();
```

### Use it with your AI agent

Paste this prompt into your AI coding assistant — it gives the agent everything it
needs to try the package and report back honestly:

```text
You are helping me use the jsql-neo npm package. Work step by step and report what happened at each step.

1. Read the repository README (README.md), doc/api-reference.md, and doc/sql-reference.md if you need SQL details.
2. Install the package: npm install jsql-neo
3. Write a small Node.js script that uses the documented API:
   const { Database, executeSQL } = require('jsql-neo');
   const db = new Database(':memory:');
   await executeSQL(db, "CREATE TABLE users (id INT PRIMARY KEY AUTO_INCREMENT, name TEXT)");
   await executeSQL(db, "INSERT INTO users (name) VALUES ('Alice')");
   await executeSQL(db, "INSERT INTO users (name) VALUES ('Bob')");
   const { rows } = await executeSQL(db, "SELECT * FROM users");
   console.log(rows);
   db.stop();
4. Run the script and report the exact output, the jsql-neo version you installed, and any errors you hit with how you worked around them.
5. Do not invent APIs — if something is not in the README or doc/, say so instead of guessing.
```

### Wire protocol server

```bash
jsql serve --port 3306 --data-dir ./data --no-auth
```

All four protocols share the same port:

```bash
# MySQL clients (mysql CLI, mysql2, DBeaver, DataGrip …)
mysql -h 127.0.0.1 -P 3306 -u root

# PostgreSQL clients (psql, pg, pgAdmin …)
psql "host=127.0.0.1 port=3306 user=postgres dbname=app"

# MongoDB clients (mongosh, mongodb driver, Compass …)
mongosh "mongodb://127.0.0.1:3306/app?directConnection=true"

# Redis clients (redis-cli, ioredis …)
redis-cli -h 127.0.0.1 -p 3306 PING
```

`--no-auth` allows connections without a password and is intended for local
development only. Without it, the server rejects every client connection by
default; configure authentication before exposing the port to any non-local
network.

Pass `--mysql-only` to serve the MySQL wire protocol alone.

### Browser / WASM

```js
import { JSQL } from 'jsql-neo/wasm/browser.mjs';
const db = new JSQL();
// same API as the Node.js native client
```

### 🦀 NativeJSQL

Pure Rust native bindings — the highest-performance way to run JSQL-NEO:

- **Low abstraction overhead** — direct calls into the Rust core
- **Batch operations** — ~700k rows/sec measured on 200k rows (`INSERT` in 5k batches)
- **Automatic memory management** with smart caching

**Install:**

```bash
npm install jsql-neo
```

**Usage:**

```javascript
const { NativeJSQL } = require('jsql-neo');
const db = new NativeJSQL();          // :memory: — persist by passing a path
await db.start();
```

#### Columnar bulk insert (beta)

`insertColumns(table, columns)` hands typed arrays straight to Rust — no JSON, no row
objects. Strings use `{ offsets: Uint32Array, data: Uint8Array }`, where `offsets` are
UTF-8 **byte** offsets (not character offsets) into the `data` buffer:

```javascript
await db.createTable('users', {
  age: 'integer',
  score: 'float',
  name: 'string',
});

await db.insertColumns('users', {
  age: new Int32Array([30, 25, 41]),
  score: new Float64Array([1.5, 2.25, 3.75]),
  name: {
    offsets: new Uint32Array([0, 5, 8, 13]),
    data: Buffer.from('AliceBobJosé'),
  },
});
```

Columns can also be views into a `vmemex` shared-memory pool (`open()` / `alloc()`),
in which case the data is never copied on either side of the boundary. Supported
types: `i8`/`u8`/`i16`/`u16`/`i32`/`u32`/`f32`/`f64`/`i64` TypedArrays. Buffers are
borrowed for the duration of the call. `beforeInsert` / `afterInsert` hooks are not
invoked on this path in the beta. Older native binaries without `jsqlInsertColumns`
fall back to `insertMany` automatically.

### Storage modes

| Mode | Usage | Use Case |
|---|---|---|
| Memory | `new Database(':memory:')` | Testing, caching |
| Disk | `new Database('./data/app', { mode: 'disk' })` | Production persistence |
| Hybrid | `new Database('./data', { mode: 'hybrid', flushInterval: 3000 })` | Performance + durability |

File mode (`new Database('./data/db.json')`) is **not** an in-memory store that only
writes on exit. Every `insert` / `insertMany` / `update` / `updateById` / `remove` /
`removeById` / `softDelete` / `truncate` appends one JSONL record to `<file>.wal` and
writes it to the kernel before returning, so a `kill -9` loses nothing that already
committed. `fsync` is coalesced into a short window (`walSyncInterval`, default 20 ms)
so bulk single-row writes no longer pay one disk flush per row — set it to `0` for the
strictest per-write `fsync` behaviour (roughly an order of magnitude slower). Each insert
still appends its own record; `db.syncWAL()` forces an immediate lightweight `fsync`
(no snapshot) when you need a durability barrier at an exact point.
`save()` / `close()` / `stop()` checkpoint the WAL (write a full snapshot, `fsync`, then
truncate) and always flush any pending window first.
WAL is on by default for file mode — pass `wal: false` for the old semantics, or tune
auto-checkpointing with `walCheckpointOps` (default 1000, `0` disables). Directory
(`mode: 'disk' | 'hybrid'`) and encrypted (`encryptKey`) databases keep it off unless
you opt in with `wal: true`, because the WAL is plaintext.

> **Legacy single-file path note (main `Database` entry):** when `autoSaveInterval` is 0
> (the default), each write immediately calls `save()`, which writes the full snapshot and
> runs a checkpoint — so a `<file>.wal` frame exists only transiently and is not observable
> after the call returns; `walCheckpointOps` / `walSyncInterval` / `syncWAL()` have no
> additional effect on that path (durability still comes from the synchronous snapshot).
> The WAL frames described above remain observable on the `compat/v1` file-mode path
> (or set `autoSaveInterval > 0` to let frames accumulate until the timer fires).

---

## Query results

`db.query()` / `executeSQL()` return **one result in three shapes**:

```js
const r = await db.query('SELECT city, COUNT(*) AS c FROM users GROUP BY city');
r.columns   // ['city', 'c']
r.rows      // [['LA', 1], ['NY', 2]]
r.raw       // [{ city: 'LA', c: 1 }, { city: 'NY', c: 2 }]
```

`raw` is the object form of `rows`: its keys are exactly `columns`, and that
includes computed, aggregate and scalar-subquery columns. It is **not** the
pre-projection source row. For SELECT results `raw.length === rows.length`
always holds; non-SELECT statements may omit `raw`.

To check which native addon this installation is actually using:

- `jsql native status` — tag/version match (`0` = OK, `1` = mismatch or unverified)
- `jsql native verify` — re-hashes the `.node` on disk against the checksum recorded
  at install time, so a swapped or corrupted binary is caught too. `--json` prints
  a structured result for CI. States: `OK` / `MISMATCH` / `CORRUPT` / `MISSING` /
  `UNVERIFIED` / `UNREADABLE`.
- `jsql native refresh` — re-fetches a checksum-verified addon

## SQL functions

Full reference: [doc/sql-reference.md](doc/sql-reference.md).

| Group | Functions |
| --- | --- |
| JSON | `JSON_EXTRACT`, `JSON_CONTAINS` (path + type-sensitive), `JSON_SEARCH` (case-sensitive, LIKE wildcards), `JSON_SET`, `JSON_REMOVE`, `JSON_MERGE_PATCH`, … |
| Date / time | UTC wall-clock semantics; `TO_DAYS`, `FROM_DAYS`, `TO_SECONDS`, `TIME_TO_SEC`, `SEC_TO_TIME`, `DATE_ADD`, `DATE_FORMAT`, `TIMESTAMPDIFF`, … |
| Base / utility | `BIN`, `OCT`, `HEX`, `UNHEX`, `CONV`, `BIT_LENGTH`, `CRC32`, `QUOTE`, `FIND_IN_SET`, `INSERT`, `FORMAT`, `INET_ATON` / `INET_NTOA`, `MAKE_SET`, `EXPORT_SET`, `SOUNDEX` |
| Exact integers | Values above `2^53` stay exact via BigInt; integer-math functions use exact paths, floating-point ones return DOUBLE |

`JSON_TYPE` / `JSON_DEPTH` follow **MySQL semantics**: `JSON_TYPE` returns uppercase
names (`OBJECT`, `ARRAY`, `STRING`, `INTEGER`, …), and `JSON_DEPTH` returns 1 for a
scalar or empty container, 2 for a non-empty object/array of scalars. See the SQL reference.

## Columnar storage (one-shot convert)

```js
db.convertToColumnar('events');   // split each column into its own array
db.convertToRow('events');        // back to row storage
```

A **derived in-memory view**, not an on-disk format: any write invalidates it
(reads fall back to row storage), so the two can never disagree. Aggregates and
single-column `GROUP BY` scan the column arrays directly (no row objects).

Point queries measure **2.7–6.5x faster than DuckDB**; aggregation is now
**2–6x slower** (it was 36–70x before the vectorized column path). Still behind —
not claimed otherwise. `JOIN`-then-aggregate is **not** optimized yet and falls
back to the row path. Honest numbers and limits: [doc/columnar.md](doc/columnar.md).

## Vector search

Built into the SQL engine (v6.12): a `VECTOR(n)` column type, distance functions usable in
`SELECT` / `WHERE` / `ORDER BY`, and a one-call JS API for k-nearest-neighbour lookups.

```sql
CREATE TABLE docs (id INT PRIMARY KEY, title TEXT, embedding VECTOR(3));
INSERT INTO docs VALUES (1, 'cat', '[1, 0, 0]'), (2, 'dog', '[0, 1, 0]');

SELECT id, title,
       VECTOR_DISTANCE(embedding, '[1,0,0]', 'cosine') AS dist
FROM docs ORDER BY dist LIMIT 2;
```

```js
await db.insert('docs', { id: 3, title: 'cow', embedding: [0.9, 0.1, 0] });
const hits = await db.vectorSearch('docs', 'embedding', [1, 0, 0], { k: 2, metric: 'cosine' });
// => [{ row: {...}, distance: 0 }, ...]
```

Functions: `VECTOR_DISTANCE(a, b[, 'cosine'|'l2'|'inner'])`, `COSINE_SIMILARITY`, `COSINE_DISTANCE`,
`L2_DISTANCE`, `INNER_PRODUCT`, `VECTOR_NORM`, `VECTOR_DIMS`. Values are validated on write
(finite numbers, dimension must match) and stored as canonical JSON array text so they survive
snapshots, WAL, export/import and every wire protocol. Search is exact (brute-force scan); there
is no ANN index yet. Details and limits: [doc/vector-search.md](doc/vector-search.md).

## ELF bytecode engine (beta)

An `.elf` file is itself the container: a single `PT_LOAD` (R|X) covers the whole payload;
on load it is `mmap`ed and the code slice is handed to the engine zero-copy — no copying, and
no instruction parsing at load time.

```js
const { elfvm } = require('jsql-neo');

elfvm.run('./program.elf');       // Cranelift JIT, compiled to host machine code
elfvm.run('./fib.elf', 30);       // pass arguments when the entry declares parameters (must be safe integers)
elfvm.runInterp('./program.elf'); // per-instruction interpreter, bounds-checked throughout
```

Results are always exact i64 `BigInt`. The same bytecode produces value-for-value identical
results on both paths.

**File layout** (little-endian): `0x00` Elf64_Ehdr (ET_EXEC, `e_machine=0xE1F0`) ·
`0x40` Elf64_Phdr (PT_LOAD, offset 0, R|X) · `0x78` payload header (`"ELFV" | ver |
flags | code_len | entry`) · `0x88` bytecode.

**ISA**: stack-based i64, `PUSH/DUP/DROP`, `ADD/SUB/MUL/DIV/MOD/NEG`, `EQ/LT/LE`,
`JMP/JZ/JNZ`, `CALL u32 argc u8` / `RET`, `LOAD/STORE u16`, `PRINT`.

Measured (this machine, 2,000,000 loop iterations): interpreter 974 ms (2.05 Miters/s),
JIT 10.4 ms (191 Miters/s) — **93×**, with identical results. At compile time the JIT runs
static depth analysis (operand-stack lower/upper bounds, local slot indices, call arity) and
rejects out-of-range bytecode outright; `DIV/MOD` by zero returns a JS error instead of
delivering `SIGFPE` to the process. Recursion depth is still bounded by the host thread
stack — use `runInterp` for untrusted input.

## ✨ XQL integration

Query JSQL tables with [XQL](https://github.com/vexify-org/XQL): SQL wired directly onto
documents, with equality hash indexes and range indexes, no slower than hand-written JS
loops, and pipe-style syntax.

```js
const { NativeJSQL } = require('jsql-neo');
const db = new NativeJSQL();
await db.start();

db.use(require('jsql-neo/lib/plugins').xql());

// standard SQL
const rows = await db.xql('SELECT name FROM users WHERE age > 18 ORDER BY name');
// pipe style (same semantics)
const pipe = await db.xql('FROM users |> WHERE age > 18 |> SELECT name |> ORDER BY name');

// indexes: equality → hash index O(1), range → ordered index O(log n + k)
db.xqlIndex('users', 'id');
db.xqlIndex('users', 'score', 'range');
```

After a write (INSERT / UPDATE / DELETE) the XQL cache is invalidated automatically and
rebuilt on the next query; XQL is read-only and never writes back — the JSQL engine remains
the single source of truth for data. See [PLUGINS.md](PLUGINS.md#xql-plugin).

---

## Network access

The **CLI startup path makes no network requests at all** — queries, scripts and
`jsql serve` are entirely local. External access is confined to commands you
invoke explicitly, and every such site carries a `NETWORK:` comment in the
source stating why it cannot be done locally:

| Command / timing | Target | Why it needs the network | How to disable |
| --- | --- | --- | --- |
| `jsql star` | `auth.vexify.top` + GitHub | OAuth authorization has to go through the server | `JSQL_OFFLINE=1` |
| `jsql star --token-check` | `api.github.com` | star status only exists on the GitHub account | `JSQL_OFFLINE=1` |
| `jsql update` | `registry.npmjs.org` | "is there a newer version" only exists in the registry | `JSQL_OFFLINE=1` |
| `jsql plugin list\|search\|info\|install` | `registry-beta.vexify.top` | the plugin catalogue only exists remotely | `JSQL_OFFLINE=1` |
| `npm install` (postinstall) | GitHub releases (`github.com`) | the precompiled Rust `.node` is not in the npm tarball | `JSQL_NO_NATIVE_DOWNLOAD=1` or `JSQL_OFFLINE=1` |

`npm install` downloads the prebuilt addon from the official GitHub release host
and verifies it against the published `SHA256SUMS`; a mismatch (or a missing
manifest) aborts the download. **No third-party mirror is used by default.** If
`github.com` is unreachable you can opt into a proxy explicitly:

| Variable | Meaning |
| --- | --- |
| `JSQL_GHPROXY` | Comma-separated proxy prefixes, tried in order (e.g. `https://gh-proxy.com/`). Empty/unset = direct only. |
| `JSQL_GHPROXY_TOKEN` | Optional bearer token, sent as `Authorization: Bearer …` **only** to the proxy origins listed in `JSQL_GHPROXY` (never to `github.com`, never on cross-origin redirects). |
| `JSQL_NATIVE_SHA256` | Pin the expected digest instead of reading `SHA256SUMS`. |

`JSQL_OFFLINE=1` disables every external request at once; affected commands
report the reason instead of failing silently. Loopback traffic (the
`127.0.0.1` links between `jsql serve` and the client / Web UI) is not
external access and is unaffected.

`jsql native status|refresh|verify` is **entirely local** — it reads
`native/.installed.json` and hashes the on-disk addon. `verify --json` is
suitable for CI gates. See [doc/cli.md](doc/cli.md).

## Repository layout

| Path | What it is |
|---|---|
| `lib/` | Core JS engine: `Database`, `executeSQL`, query planner, indexes, WAL, columnar view, plugins |
| `bin/` | `jsql` CLI entry point: command registration, flag parsing and dispatch (`jsql`, `jsql serve`, TUI, Web UI launcher) |
| `src/cli/` | Plugin subcommand modules loaded by `bin/jsql` |
| `wasm/` | Prebuilt WASM bundle and browser entry (`wasm/browser.mjs`) |
| `nativesrc/` | Rust workspace: core engine, N-API native addon, WASM bindings |
| `test/` | Node test suite (`npm test`) |
| `doc/` | Documentation: API reference, SQL reference, architecture, wire protocols |
| `examples/` | Runnable examples: browser, ORMs, playground |
| `bench/` | Benchmarks |
| `scripts/` | Build, release and maintenance scripts |

---

## 📖 Documentation

Detailed docs live in `doc/` — click to read.

| Document | Description |
|---|---|
| [doc/index.md](doc/index.md) | Overview, architecture, concepts |
| [doc/why.md](doc/why.md) | Why JSQL-NEO exists, design philosophy |
| [doc/architecture.md](doc/architecture.md) | Layers, file map, read/write paths, engine selection |
| [doc/comparison.md](doc/comparison.md) | Engineering metrics vs the li compiler project |
| [doc/quick-start.md](doc/quick-start.md) | Install, API basics, Web UI |
| [doc/multiprotocol.md](doc/multiprotocol.md) | One-port multi-protocol server, sniffing logic |
| [doc/mysql.md](doc/mysql.md) | MySQL protocol: auth, system vars, syntax, FAQ |
| [doc/postgresql.md](doc/postgresql.md) | PostgreSQL protocol: SCRAM-SHA-256, wire v3, SQLSTATE |
| [doc/mongodb.md](doc/mongodb.md) | MongoDB protocol: BSON, commands, operators, aggregation |
| [doc/redis.md](doc/redis.md) | Redis protocol: data types, commands, TTL, snapshots |
| [doc/api-reference.md](doc/api-reference.md) | Full API: `Database`, `executeSQL`, config options |
| [doc/sql-reference.md](doc/sql-reference.md) | SQL: statements, data types, functions, operators, indexes |
| [doc/xql-language.md](doc/xql-language.md) | XQL: in-process array query language reference |
| [doc/cli.md](doc/cli.md) | CLI: `jsql tui`, `jsql serve`, `jsql ui` |
| [doc/columnar.md](doc/columnar.md) | Columnar view: use cases, limits, DuckDB benchmarks |
| [doc/vector-search.md](doc/vector-search.md) | Vector search: `VECTOR(n)` type, distance functions, KNN queries, limits |
| [doc/changelog.md](doc/changelog.md) | Release notes |
| [doc/release.md](doc/release.md) | Release process: versioning, tags, npm channels, backfilling |
| [doc/OPEN-ISSUES-TODO.md](doc/OPEN-ISSUES-TODO.md) | Issue progress and per-issue fix log |

---

## 🤝 Contributing & License

Apache-2.0 License — contributions welcome!

- **GitHub:** [vexify-org/JSQL-neo](https://github.com/vexify-org/JSQL-neo)
- **Plugins:** [vexify-org/jsql-plugins](https://github.com/vexify-org/jsql-plugins) — e.g. `install-systemd` for systemd supervision
- **Issues:** [Open an issue](https://github.com/vexify-org/JSQL-neo/issues)
- **PRs:** Fork → branch → PR — thank you!
- **Contributing:** [CONTRIBUTING.md](CONTRIBUTING.md)
- **Contributors:** [CONTRIBUTORS.md](CONTRIBUTORS.md)
- **Plugin list:** [PLUGINS.md](PLUGINS.md)
- **Dev container:** [jsql-neo/devbox](https://github.com/jsql-neo/devbox) — reproducible dev environment (Docker/devcontainer)
- **Code of Conduct:** [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)
- **Support:** [SUPPORT.md](SUPPORT.md) — where to ask, supported versions
- **Email:** [support@vexify.top](mailto:support@vexify.top)
- **Governance:** [GOVERNANCE.md](GOVERNANCE.md) — roles, decisions, releases
- **Citation:** [CITATION.cff](CITATION.cff)
- **Security:** [SECURITY.md](SECURITY.md) — report privately to vbot@tinkmail.me using the [required format](doc/vuln-report-format.md)
