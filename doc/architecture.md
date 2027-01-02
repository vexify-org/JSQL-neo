# Architecture Overview

> Applies to **v6.12.0**.

This document explains the layers of JSQL-NEO, the responsibilities of each layer and its key files, and the full path of a write / query from entry point to disk. The goal is to let contributors quickly locate "which layer should I change" instead of reading file by file.

## Layers

```
┌──────────────────────────────────────────────────────────────┐
│ Interface  bin/jsql · lib/tui.js · lib/web_ui.js · wasm/     │
├──────────────────────────────────────────────────────────────┤
│ Protocols  lib/multiserver.js                                │
│            mysql_server · pg_server · mongo_server ·         │
│            redis_server                                      │
├──────────────────────────────────────────────────────────────┤
│ Compat     mysql_compat · sqlite_compat · nedb_compat        │
├──────────────────────────────────────────────────────────────┤
│ Engine     lib/database.js (transactions / WAL / lifecycle)  │
│            lib/table.js (row storage / indexes / constraints)│
│            lib/sql.js (lexer / parser / planner / executor)  │
│            lib/query.js · btree.js · row_cache.js ·          │
│            columnar_fast.js                                  │
├──────────────────────────────────────────────────────────────┤
│ Native     lib/native_client.js (N-API load + stub fallback) │
│            postinstall.js (prebuilt artifact download)       │
├──────────────────────────────────────────────────────────────┤
│ Rust core  nativesrc/jsql-neo-core · jsql-neo-native         │
│            (N-API) · jsql-neo-wasm (wasm-bindgen)            │
└──────────────────────────────────────────────────────────────┘
```

Dependencies are strictly one-directional: upper layers may call lower layers, but lower layers never `require` upper layers. The protocol layer depends only on the public methods of `Database` and never touches the internal structures of `table.js`.

## Directory Map

| Path | Responsibility | Size (lines) |
| --- | --- | --- |
| `lib/sql.js` | SQL lexing, parsing, query planning and execution | ~17.9k |
| `lib/database.js` | Connections, transactions, WAL, `syncWAL()`, checkpoints | ~5.2k |
| `lib/table.js` | Tables, indexes, constraints, bulk inserts | ~3.5k |
| `lib/mongo_server.js` / `mysql_server.js` / `pg_server.js` | Three Wire Protocols | 3.0k / 2.7k / 2.8k |
| `lib/native_client.js` | Load `.node`, export stubs, expose `NATIVE_AVAILABLE` | ~1.8k |
| `lib/multiserver.js` | Single-port first-packet sniffing gateway | — |
| `lib/query.js` / `btree.js` / `row_cache.js` / `columnar_fast.js` | Filter compilation, B+ tree, row cache, columnar fast path | — |
| `src/cli/` | CLI subcommands and plugin commands | — |
| `nativesrc/jsql-neo-core` | Rust engine: `engine/{memory,hybrid,table}.rs`, `storage/wal.rs` | ~3.4k (all Rust) |
| `nativesrc/jsql-neo-native` | N-API bindings (`src/lib.rs`, 399 lines) | — |
| `nativesrc/jsql-neo-wasm` | wasm-bindgen bindings (418 lines) | — |
| `wasm/` | Prebuilt browser artifacts and `.d.ts` | — |
| `test/` | Node test suite (`npm test`), including `issue-*.test.js` regressions | — |

> Line counts and file counts are approximate snapshots at release time and drift as the code evolves; treat the
> numbers as order-of-magnitude guidance, not a strict contract.

## A Single Write

1. **Entry point** — `db.table('t').insert(row)` or `db.table('t').insertMany([...])` (equivalent to `db.insert('t', row)` / `db.insertMany('t', [...])`; see [table.js](../lib/table.js)).
2. **Memory** — the row is written to row storage and indexes are updated; `insertMany` triggers only one WAL record after the whole batch is loaded.
3. **WAL** — `_walLogUpsert` → `_writeWAL` in `lib/database.js`. The default is `walSyncInterval: 20` (millisecond-level coalescing window); `0` means `fsync` every record; call `db.syncWAL()` when you need to force a flush to disk.
4. **Checkpoint** — after accumulating `walCheckpointOps` (default 1000) entries, the WAL contents are merged back into the snapshot and the WAL is truncated.

The Rust-side `storage/wal.rs` is a reserved implementation of the same protocol and is not enabled on the N-API path today; **actual persistence is governed by the JS layer**, which is also why "in disk mode, inserts only hit disk after `stop()`".

## A Single Query

1. `lib/sql.js` performs lexing / parsing and generates a plan;
2. `lib/query.js` compiles `WHERE` into a filter function (equality / range / `IN` use indexes, everything else does a full scan);
3. Row storage or the columnar fast path (`columnar_fast.js`) produces result rows;
4. The protocol layer encodes the results into MySQL / PG / Mongo / Redis response frames.

`lib/sql.js` is the largest single file; when changing SQL semantics, look first at its parser and executor sections. `join`, `savepoint`, and `alter table` all have dedicated tests anchoring them.

## Three Engines

| Entry point | Implementation | Loading |
| --- | --- | --- |
| `Database` | Pure JS | Direct `require`, no external dependencies |
| `NativeJSQL` | Rust N-API | `lib/native_client.js` loads the `.node` for the matching platform |
| `JSQL` | Rust → WASM | `lib/wasm.js` / `wasm/browser.mjs` |

The three APIs are aligned, but **there is no automatic runtime fallback**: which one is used is determined by the entry point. Prebuilt `.node` binaries cover Linux x64 (glibc / musl), macOS arm64 / x64, and Windows x64 / arm64; on other platforms loading only prints a stub warning, and calling a native method is what throws `NATIVE_UNAVAILABLE`.

## Multi-Protocol Gateway

`lib/multiserver.js` reads the first packet on a single port: MySQL handshake packets, PG `StartupMessage`, Mongo `OP_MSG/OP_QUERY`, and Redis `RESP` are each routed to the corresponding server. The protocol layer shares the same `Database` instance, while Redis uses an independent key namespace. `--mysql-only` skips sniffing and starts the MySQL server directly.

## Build and Release

| Command | Purpose |
| --- | --- |
| `npm run build:native` | Invokes `scripts/build-native.js` to build the three Rust crates |
| `postinstall.js` | Downloads the prebuilt `.node` for the platform, keeping the stub on failure |
| `node scripts/release.js X.Y.Z` | Atomically updates version markers and CHANGELOG |
| `npm run check:release` | Pre-release metadata gate |

The CI matrix is Node 18/20/22/24 × Linux / macOS / Windows, plus Clippy, fmt, and bootstrap verification. Prebuilt artifacts are no longer provided for Linux ARM.

## Test Layers

- `test/smoke.js` — minimal usability;
- `test/sql-*.test.js`, `null-semantics`, `join`, `savepoint`, `alter-table` — semantic correctness;
- `test/issue-*.test.js` — regression anchor for each fixed issue; add one with every new fix;
- `test/multiprotocol.test.js` / `mongo-*.test.js` — end-to-end tests for protocols and the compatibility layer.

`test:all` covers all 237 files; `test` is the subset used by the release gate.

## Extension Points

- **Plugins** — `lib/plugin.js` + `src/cli/plugin.js`; plugins are mounted as CLI subcommands (such as `install-systemd`), see [vexify-org/jsql-plugins](https://github.com/vexify-org/jsql-plugins).
- **XQL** — `lib/xql/` is an in-process query layer for JS arrays and objects, independent of the SQL engine; for syntax see the [XQL Language Reference](xql-language.md).
