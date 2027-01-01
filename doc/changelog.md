# Changelog

> Current version: **6.11.7** (2027-01-01)
>
> This page summarizes **key / notable changes** in reverse version order (security fixes, data corruption fixes, new features, breaking changes).
> For the complete item-by-item record, see [CHANGELOG.md](../CHANGELOG.md) in the repository root.

## [Unreleased]

> Not yet released: this page is generated from the root CHANGELOG.md only at release time.

## 6.10.5 — 2026-12-07

### Added
- Regular secondary indexes also maintain an ordered B-Tree; `ORDER BY` + index uses ordered scans; range predicates are pushed down to the B-Tree, and keyset pagination uses index ranges (#715 #716, PR #725).
- The WASM engine accepts `CREATE INDEX` / `DROP INDEX` (registered within the session; UNIQUE is explicitly rejected) (#717, PR #725).

### Changed
- Deep pagination materializes only the target range (100k rows `OFFSET 90000`: 80ms → 31.5ms); the WASM row reconstruction plan cache improves by about 20%.
- bindings (WASM/NATIVE) object API aligned with pure JS (audit12 group A, PR #730).
- Version 6.10.4 → 6.10.5, with documentation annotations updated accordingly.

### Fixed
- audit12 batch (PR #726–#734): wire protocol response precision and foreign-key error codes, persistence/migration leftovers and version guardrails, soft-deleted unique keys and trigger rollback, date epoch comparison / `INSERT SET` / DISTINCT CI folding, PG `EXCLUDED` and JSON parameters, orphaned transactions on disconnect, `COLLATE bin` and Mongo `_id` schema isolation.
- Mutation coverage testing strengthened (PR #724).

## 6.10.4 — 2026-12-06

### Fixed
- **audit9 batch (64 defects)**: MySQL/PG/Mongo/Redis wire protocol fixes, crash recovery (WAL checkpoint, savepoint no longer resurrects), transaction guards, uniqueness re-check over existing data, array/object column type validation, etc.
- **audit10 batch (G1–G9)**: allowWrites valve, plugin async install rollback, grouped window aggregation, parameter binding, port validation, PG routing and DCL, backup export views, etc.

### Changed
- Version 6.10.3 → 6.10.4, with documentation annotations updated accordingly.

## 6.10.3 — 2026-12-03

### Changed
- `lib/xql` synced with upstream `vexify-org/xql` v0.3.1: added the `{ copy: true }` result copy guard and kept local fixes such as the #406 index identity cache key; also cleaned up CRLF / NUL bytes in `index.js`.

### Fixed
- #423 storage-layer error code normalization; #489 CLI graceful shutdown; #515 scalar-wrapped window aggregation; #531 XQL index cache invalidation caused missing rows after reloading a same-named collection.

## 6.10.2 — 2026-11-30

## 6.10.1 — 2026-11-24

### Fixed
- #477 WAL batch inserts on tables without a primary key no longer write a whole-table mirror; the WAL for 1 million rows drops from about 210MB to 20MB, and recovery throughput improves substantially.

## 6.10.0 — 2026-11-24

### Changed
- #475 bulk write hot path sped up (bigintJson fast path, insertMany plan hoisting, B-Tree sequential append).
### Fixed
- #476 WAL replay caches the primary-key mapping per table, eliminating O(n²) recovery for bulk upserts.

## 6.9.1 — 2026-11-24

### Added
- #474 `Database#syncWAL()`: a lightweight durability barrier that fsyncs only WAL records already written.

## 6.9.0 — 2026-11-24

### Changed
- #472 WAL switched to a persistent append handle + batched writes + fsync window coalescing (default 20ms); single-row write throughput is about 25×.
### Fixed
- #473 fsync and close the handle before checkpointing, avoiding writes to an already unlinked old inode.

## 6.8.27 — 2026-11-24

### Fixed
- #445–#469 soft-delete restore, composite unique index persistence (__uniqueGroups__), DDL rollback cleanup inside transactions,
  atomic meta.json writes, CSV/JSON import allowlist projection, recursive CTE JOIN, WAL transaction frame replay,
  window DISTINCT deduplication, directory-level file locks, plus multi-protocol and type fixes for PG/MySQL/Mongo/Redis.

## 6.8.26 — 2026-11-23

### Fixed
- #327–#419 WebUI status codes (400/404/500), RENAME COLUMN/TABLE constraint rewriting,
  CSV row-width warnings, Mongo BSON Int64 lossless round-trip and ListIndexes, PG status codes and type OIDs,
  aggregation/window/INSERT SELECT semantics, Redis type validation, tui and plugin hooks, and many other fixes.

## 6.8.25 — 2026-11-23

### Fixed
- #322–#325 CASE base expressions and WHEN/THEN binary expressions, window OVER binary expressions,
  YEARWEEK default mode=0, CAST(... AS DECIMAL(p,s)) rounding of negative half values.

## 6.8.24 — 2026-11-22

### Fixed
- #247 disk mode is handled by the pure JS engine when no native module is available; #295 file locks enabled by default;
  #277 PostgreSQL Bind result format codes take effect.

## 6.8.23 — 2026-11-22

### Fixed
- #258 scalar subquery returning multiple rows reports 1242; #293 JSON_ARRAYAGG/JSON_OBJECTAGG;
  #298–#300 TUI width handling for emoji, escaped quotes, and history file not embedding pid.

## 6.8.22 — 2026-11-22

### Fixed
- #267 VARCHAR length in Unicode code points; #265 sqlite nested transaction uses SAVEPOINT;
  #294 WASM stop/start clears table metadata; #273/#307 MySQL prepare metadata and COM_FIELD_LIST.

## 6.8.21 — 2026-11-22

### Fixed
- #271 MySQL column flags; #275/#276 PG CancelRequest and Bind parameter validation;
  #278 Mongo batchSize/getMore; #283 unknown aggregation stage reports 40324.

## 6.8.20 — 2026-11-22

### Fixed
- #296/#297 sqlite columns types and empty-string no-op; #306 MySQL ColumnDefinition41 schema;
  #279/#282 Mongo $push options and $unwind scalar expansion.

## 6.8.19 — 2026-11-22

### Fixed
- #272/#274 MySQL COM_INIT_DB and errno/SQLSTATE mapping;
  #308–#311 PG DDL tag, ParameterDescription, and BOOLEAN typlen.

## 6.8.18 — 2026-11-22

### Fixed
- #286/#287 Redis SET option mutual exclusion and prototype-chain members; #280/#281 Mongo count skip and listIndexes direction;
  #310 PG wrong-password SQLSTATE 28P01.

## 6.8.17 — 2026-11-22

### Fixed
- #253 mysql_compat multiple result sets; #254 PG Describe/Close name resolution;
  #261 column-store three-valued logic; #268 AUTO_INCREMENT 0; #269 INSERT IGNORE row-level warnings.

## 6.8.16 — 2026-11-22

### Fixed
- #255 Mongo ordered insert; #256/#257 date functions with NULL; #266 DECIMAL scale;
  #270 rounding decimals in integer columns.

## 6.8.15 — 2026-11-22

### Fixed
- #259/#260 directory-mode WAL replay and encryptKey encryption at rest; #262 explicit error on table corruption;
  #263 WAL append failures reported; #264 sqlite exec multiple statements.

## 6.8.14 — 2026-11-22

### Fixed
- #248 bulk ON DUPLICATE KEY UPDATE accumulates per row; #249 SET DEFAULT;
  #250 updateById constraint validation; #251 string CHECK; #252 ADD COLUMN NOT NULL backfill.

## 6.8.13 — 2026-11-22

### Fixed
- #301 HTTP client timeout; #302 NeDB index API; #303 plugin hook write-back;
  #304 Cache.expire negative-number error; #305 unified duplicate-key error messages.

## 6.8.12 — 2026-11-22

### Fixed
- #284/#285 BSON integer and Binary encoding; #290 bitwise NOT 64-bit semantics;
  #291/#292 GROUP BY / ORDER BY type normalization.

## 6.8.11 — 2026-11-22

### Fixed
- #243 CAST large-integer precision; #245 unified UNIQUE/PRIMARY ci semantics; #246 RENAME TABLE foreign keys;
  #288/#289 SUBSTRING/INSERT string functions operate on code points.

## 6.8.10 — 2026-11-22

### Fixed
- #312 Mongo $group accumulators; #313 Redis EXPIRE conditional options; #315 listIndexes nsNotFound;
  #316 negative limit; #320 encryptKey byte-length validation.

## 6.8.9 — 2026-11-22

### Fixed
- #314 strict validation of LPOP/RPOP count; #317 REGEXP error codes; #318 LPAD/RPAD with NULL;
  #319/#321 unref timers for Cache and data files.

## 6.8.8 — 2026-11-21

### Fixed
- PG aborted-transaction SET, CSV literal \N, BOM header, Redis binary misdetection, Mongo secondary unique index UPDATE.

## 6.8.7 — 2026-11-21

### Fixed
- #238 formatDate duplicate format specifiers; #239 DATE four-digit years 0001-0099;
  #240 aggregate columnTypes matched by alias incorrectly; #241 Cache.keys escaping.

## 6.8.6 — 2026-11-21

### Fixed
- Batch fixes across the SQL engine/functions/column store, MySQL/PG/Redis/Mongo protocols, compat layers, and IO utilities (#188–#237).

## 6.8.5 — 2026-11-21

### Fixed
- Batch fixes for issues #138–#179.

## 6.8.4 — 2026-11-20 (Redis RESP semantics fixes)

### Fixed
- **SET expiry/option validation** (#157, #158): non-positive EX/PX values raise an error; NX+XX are mutually exclusive, and duplicate options report a syntax error.
- **EXISTS** deduplicates repeated keys (#159).
- **PERSIST** schedules a snapshot after success (#160).
- **ZADD/ZINCRBY** strict float validation, rejecting trailing garbage such as `1abc` (#161).

## 6.8.3 — 2026-11-20 (unique indexes + function fill-in + Redis/SQLite/Mongo compatibility)

### Added
- **Infix `MOD`** (#142), `STRCMP` / `BIT_AND|OR|XOR` aggregates / `JSON_ARRAY_APPEND|INSERT` (#141).
- **`CREATE UNIQUE INDEX` enforces uniqueness** (#138): single-column and composite unique constraints take effect on insert/update.

### Fixed
- **JSON_TYPE/JSON_DEPTH semantics aligned with the docs** (#139), `%j` zero padding (#140),
  `INET_NTOA` out-of-range NULL (#148), two-argument `ADDDATE/SUBDATE(date,N)` form (#149).
- **Redis integer semantics** (#143–#146): INCR* uses BigInt to validate int64, EXPIRE rejects decimals,
  LRANGE handles negative indexes beyond both bounds, KEYS supports glob character sets.
- **SQLite get() respects pluck/raw** (#147).
- **MongoDB seven items** (#150–#156): update operators and unknown-operator errors, dotted-path traversal, find projection,
  $lookup, $unwind preserveNull, field-level $not, $project exclusion and expression evaluation.

## 6.8.2 — 2026-11-20 (SQL semantics fixes + native aggregation + memory/install fixes)

### Added
- **Rust-side columnar aggregates SUM/AVG/MIN/MAX** (#126): added `db.aggregate(table, op, field)`,
  which performs a single pass over native row buffers, avoiding pulling the whole table back into JS; exported from both native and WASM.
- **Binary integer literals `0b1010`** (#118) and the scalar function **`PI()`** (#125).

### Fixed
- **SQL semantics fixes** (#119, #129–#136): BINARY/CAST AS BINARY makes LIKE/REGEXP case-sensitive;
  TIMESTAMPDIFF truncates negative differences toward zero; MAKEDATE returns NULL for non-positive day counts; MOD with a huge integer and a fractional divisor no longer throws;
  NULLIF compares by SQL type equality; STR_TO_DATE read-back validation rejects invalid calendar dates; ROUND/TRUNCATE fast path for large integers
  supports fractional digits; CONV converts negative numbers using 64-bit two's complement; TRIM parses with remstr omitted.
- **Integer primary key findById full table scan** (#123, #124): `INTEGER PRIMARY KEY` is inferred auto-increment by default,
  taking the O(1) `jsqlFindById` path.
- **live large tables no longer participate in row-level LRU** (#127): once the threshold is reached, a rowCache is attached and rows are evicted one by one.
- **postinstall dead paths and silent failures** (#128): removed the non-existent server build path, made errors loud,
  and filled in darwin-x64 CI assets.

## 6.8.1 — 2026-11-19 (Mongo array-field filtering + find sort)

### Fixed
- **MongoDB array-field filter semantics were entirely missing, and `find` silently ignored `sort`**: `_match` / `find` commands and
  `_matchRow` / `_matchOperator` / `_compileMatcher` compared array fields as whole values, so `{tags:"a"}` never matched
  `tags:["a","b"]`, and the same applied to `$in`/`$nin`/`$ne`/range. Element semantics are now in place (a scalar condition matches if it matches the field value or
  any array element; range operators never compare null/missing values); added `$all`; `$elemMatch`
  supports scalar elements. `find` sorts by `doc.sort` before applying skip/limit (previously sort only worked in aggregate,
  so sort+pagination fetched the wrong page); `findAndModify` also supports `doc.sort`; sorting logic extracted into `sortRows()`.
  The `table.js` compile fast path now includes `valuesEqual` / `arrayIncludesValue` (`$ne` uses strict `!==`, so byte-identical
  ObjectIds were misjudged), and fixed ObjectId conditions being compiled as nested objects; the index fast path now falls back to full-table
  filtering on schemaless and object/array/json columns (index keys only store whole-field values, so rows matched by element were silently dropped).

## 6.8.0 — 2026-11-19 (math functions fill-in + LOCATE positioning)

### Fixed
- **15 declared math functions silently returned NULL**: `LOG` / `LOG10` / `LOG2` / `LN` / `EXP` / `SIN` /
  `COS` / `TAN` / `ASIN` / `ACOS` / `ATAN` / `ATAN2` / `DEGREES` / `RADIANS` / `COT`
  were declared in `MATH_SCALAR_FNS` (arguments are converted to number), but `applyScalarFunction`'s switch
  lacked matching branches, so all fell through to `default: return null`; for example `SELECT LOG2(8)` returned NULL.
  Branches are now added one by one: `LOG(X)` is the natural logarithm, `LOG(B, X)` uses base B, `ATAN(Y, X)` equals
  `ATAN2(Y, X)`; any NULL argument returns NULL, and out-of-domain values return NULL via `finiteOrNull`,
  consistent with `SQRT` / `POWER`.
- **`LOCATE(substr, str, pos)` ignored the third argument**: the three-argument form degraded to two arguments,
  so `LOCATE('b','abcabc',3)` returned 2 (should be 5). `codePointIndexOf` now accepts `startPos`
  (1-based, inclusive) and scans rightward from there, still returning the **absolute** character position; `pos < 1` is treated as 1,
  positions beyond the string length return 0, and counting is still by Unicode code point (continuing the #111 semantics). The two-argument form and `INSTR` are unchanged.

## 6.7.7 — 2026-11-18 (Mongo persistence fixes)

### Fixed
- **Schemaless Mongo collections were entirely lost after flushing to disk**: `createTable(name, {})` made `buildEncoders` produce
  0 encoders, so each row was written as a 4-byte empty stub, and `readTableSync` treated the first zero-length row as the block terminator — after restart there were 0 rows.
  Empty schemas now generate encoders from the union of row fields; also added `TYPE.DATE` (previously BSON dates fell into the generic object branch and were
  stored as `{}`). Engines created directly via `createMongoServer({ dataDir })` now use `mode: 'hybrid'`.
- **ObjectId was squashed into String at protocol boundaries, causing twin `_id` collisions and dropped documents**: BSON decoding called
  `toString('hex')` directly on `0x07`, so an ObjectId and a String with the same 24 hex chars were treated as duplicate keys, and the second document was
  silently dropped on insert (measured 148/4744 and 164/4824 drops in two batches, exactly the number of twin pairs). ObjectId is promoted to a first-class type
  (`lib/objectid.js`): BSON encode/decode, `.jsql` storage `TYPE.OID`, equality checks throughout the codebase, and `$group` /
  `distinct` canonical keys are all type-aware; real duplicates are explicitly reported as `E11000` writeErrors.

## 6.7.6 — 2026-11-17 (row-level cache)

### Changed
- **hybrid / disk modes switched to "one row cache + one row flush"**: only changed rows are appended to the table file and the
  primary-key index is updated in place; memory keeps only `{block, off}` locators, rows are read from disk when accessed, and cold rows are evicted one by one by LRU.
  Public API unchanged.

### Fixed
- The primary-key index chain pointers were wrong once the index exceeded a single block's capacity (335 entries), losing subsequent rows when reopening the database.
- Hole blocks at the end of the file are reclaimed after full-table compaction, so the file no longer only grows.

## 6.7.5 — 2026-11-17 (persistence semantics)

### Changed
- **Single-file mode writes one WAL step per operation**: file mode enables WAL by default; `insert` / `insertMany` / `update` /
  `updateById` / `remove` / `removeById` / `softDelete` / `truncate` immediately append JSONL and `fsync` when a change occurs, so `kill -9` doesn't lose committed writes;
  `save()` / `close()` / `stop()` degrade into checkpoints (write snapshot + clear WAL). Memory mode disables it automatically;
  directory mode and `encryptKey`-encrypted databases still need explicit
  `wal: true` (WAL is plaintext); `wal: false` keeps the old semantics.
- Added `walCheckpointOps` (default 1000, `0` disables): automatically checkpoints when the WAL reaches the threshold, preventing log growth.

### Fixed
- WAL failed to record `insertMany` / `update` / `delete` / `truncate` (including tables without a primary key); crash recovery no longer loses these writes.
- After `rollback` / `ROLLBACK TO SAVEPOINT`, a crash no longer "resurrects" rolled-back data (the WAL is written back immediately after rollback).
- WAL replay overwrites idempotently by primary key, so overlapping snapshot and WAL do not insert duplicate rows.

## 6.6.6 — 2026-11-15 (features + docs)

### Added
- **Release metadata gate** `npm run check:release`: the three version markers must agree + CHANGELOG must contain the current version section; wired into `npm test` / `test:all` and before publishing in `publish.yml`, so a missing section blocks release. Fully local, no network.
- **5 date/time conversion functions**: `TO_DAYS` / `FROM_DAYS` / `TO_SECONDS` / `TIME_TO_SEC` / `SEC_TO_TIME` (previously silently returned NULL).
- **16 MySQL utility functions**: `BIT_LENGTH` / `BIN` / `OCT` / `HEX` / `UNHEX` / `CONV` / `QUOTE` / `FIND_IN_SET` / `INSERT` / `FORMAT` / `CRC32` / `INET_ATON` / `INET_NTOA` / `MAKE_SET` / `EXPORT_SET` / `SOUNDEX` (previously silently returned NULL).

### Docs
- Rewrote [CLI commands](cli.md): added `native status|refresh|verify`, offline mode, `star --token-check`, release gate.
- Rewrote the [docs home page](index.md): full navigation + SQL capability overview + offline/gate features.
- README: added the SQL function list; this page's versions are aligned with the root CHANGELOG, with 6.6.5 / 6.6.2 entries added.

## 6.6.5 — 2026-11-15 (bugfix)

### Fixed
- **#105**: `JSON_CONTAINS` parses candidate and applies path (delegating to `jsonContainsValue`); `JSON_SEARCH` is now case-sensitive and supports LIKE wildcards; `jsonContainsValue` is type-sensitive; `jsonPathGet` supports array indexes and JSON null.
- **BigInt precision chain**: `mysqlNum()` lacked a bigint branch, turning negative large integers into 0; `negate` preserves precision; integer-semantics math functions use the exact BigInt path while floating-point functions fall back to DOUBLE, no longer throwing `TypeError` or silently computing wrong results.
- Added 41 regression tests (`test/issue-105.test.js` 22 items, `test/bigint-math.test.js` 19 items).

## 6.6.4 — 2026-11-15 (bugfix)

### Fixed
- **#101** Self-joins (left table without an alias, referenced by the original table name) give correct INNER/LEFT results; column references are bound uniquely per instance instead of all becoming NULL/empty rows.
- **#102** Window functions `PERCENT_RANK()` / `CUME_DIST()` implemented (previously always returned `NULL`), strictly consistent with `RANK`.
- **#103** NULL ordering for window function `ORDER BY col DESC` unified with regular ORDER BY (same NULLS policy).

## 6.6.3 — 2026-11-14 (bugfix)

### Fixed
- **#86** `VALUES(col)+1` expressions in `ON DUPLICATE KEY UPDATE` correctly resolve new-row values (previously became `NULL`).
- **#87** SQLite-compatible `.raw(true).all()` no longer executes twice (raw is just an output format switch).
- **#88** NeDB-compatible `$regex` string patterns are used directly as the regex source (previously matched the whole table).
- **#89** `LRANGE` negative indexes out of bounds clamp to 0 (consistent with Redis).
- **#90** Version comparison supports 4+ segments + numeric prerelease comparison (`alpha.10 > alpha.9`).
- **#91** MySQL multi-statements (`CLIENT_MULTI_STATEMENTS`) execute one by one, no longer rejected by `maxStatements`.
- **#92** Mixing `?N` and `?` in parameter binding consumes unoccupied slots in order (no more misbinding / bogus Too many).
- **#93** PostgreSQL Bind decodes binary formats by parameter OID (int4/int8/float8/bool).
- **#94** `LIKE` on numeric columns converts to string first (`10 LIKE '1%'` is true); `NULL LIKE` → UNKNOWN.
- **#95** `COM_PROCESS_INFO` data rows use length-encoded strings (fixing protocol desync).
- **#96** `CAST(x AS DECIMAL(p,s))` rounds to scale s.
- **#97** MySQL route rewriting recomputes the mask each time with multiple qualified tables (≥2 `db.table` no longer misaligned).
- **#98** `MIN`/`MAX` on string columns use lexicographic order and keep the result as a string (consistent with ORDER BY).
- **#99** Bare identifiers on the right side of `ON DUPLICATE` assignments are evaluated as column references (`other=other` is a valid no-op).

## 6.6.2 — 2026-11-14 (network policy)

### Added
- Unified network policy `lib/network-policy.js` and a one-switch offline mode `JSQL_OFFLINE=1`;
  the CLI startup path no longer runs a synchronous `curl api.github.com` (which previously blocked for up to ~9.5 seconds).
- `jsql native status` / `refresh` / `verify` (`--json`),
  `jsql star --token-check`; all outbound points carry `NETWORK:` comments explaining the reason.

## 6.6.1 — 2026-11-14 (bugfix)

### Fixed
- **#77** SQL `WHERE` on `BIGINT` columns now uses exact numeric comparison (previously used string lexicographic order, so `50 > 1000` was misjudged as true).
- **#78** `UNION`/`INTERSECT`/`EXCEPT` deduplication keys now use BigInt-safe serialization, so `bigint` columns no longer throw `TypeError`.
- **#79** `Table.removeById()` triggers `beforeRemove`/`afterRemove`, so `BEFORE DELETE` triggers work when deleting by id.
- **#80** `AND`/`OR`/`XOR` follow SQL three-valued logic, with `UNKNOWN` propagating correctly (no longer collapsing to `FALSE`).
- **#81** NeDB-compatible `$pull` uses the real field name + NeDB element matching semantics (previously the hardcoded key `"k"` made it a no-op).
- **#82** `DATETIME`/`TIMESTAMP` preserve sub-second precision from string input (no longer silently truncated to whole seconds).
- **#83** `BOOLEAN` columns compare numeric string literals `'1'`/`'0'` using MySQL `BOOL` numeric semantics.
- **#84** Plugin hooks execute in descending `priority` order (higher priority runs first; previously overridden by registration order).

## 6.6.0 — 2026-11-13 (semantic changes)

### Breaking
- **Date/time literals now use UTC as the stable baseline**: date literals without a timezone marker
### Changed locations
- `lib/date-types.js`: `toUtcDateString` / `toUtcDateTimeString` (previously `toLocal*`),
### Fixed
- **Test assertions made timezone-independent**: the hardcoded `1577905445` in `test/issue-71-72.test.js`

## 6.5.34 — 2026-11-13

### Fixed
- **#73 `GROUP BY <positional index>` was treated as a constant, collapsing all rows into one group**: the parser treats `GROUP BY 1`
### Added
- `test/issue-73-76.test.js`: 23 regression assertions for 4 issues (each issue covers normal behavior,

## 6.5.33 — 2026-11-11

### Fixed
- **#69 String arithmetic didn't do MySQL-style numeric prefix conversion**: `'5a' + 1` produced `"5a1"`
### Tests
- Added `test/issue-69-70.test.js` (52 items): string arithmetic, `!` logical negation,

## 6.5.31 — 2026-11-10

### Fixed (issues #63~#68, all reproduced on 6.5.30 before making changes)
- **#63 `POSITION(substr IN str)` parse error**: `IN` is a keyword, and generic function arguments
### Tests
- Added `test/issue-63-68.test.js` (30 items); the Redis part calls directly with a mock socket

## 6.5.30 — 2026-11-10

### Fixed
- **#58 `ast.rewrite()` cannot replace the root node**: when the root node has `parent === null`, replacement is
### Added
- `test/issue-59.test.js`, `test/issue-60.test.js` regression tests (a #58 test already existed).

## 6.5.28 — 2026-11-08

### Fixed
- **Two version strings missed in the 6.5.27 bump**: the README banner and the index.js header comment stayed at 6.5.26.
### Added
- `jsql native status` / `refresh` / `verify` (`--json` structured output).
### Performance
- **Result BigInt finalization changed from generic deep recursion to a compact loop**. Previously, each SQL result's rows
### Tests
- Added `test/result-raw.test.js`(23) / `test/native-install.test.js`(7) /
### Issue wrap-up
- #45 / #46 / #47 / #48: PR #49 merged, corresponding regression tests all green (3/9/3/4),

## 6.5.27 — 2026-11-08


## 6.5.26 — 2026-11-07

### Fixed
- **`result.raw` returns wrong values for all computed/aggregate columns (issue #43)**:
### Tests
- Previously neither README nor docs had any raw documentation, and no test had any `.raw` assertion —
### Known issues (not fixed in this release)
- The `postinstall` Windows EPERM fallback swallows `unlinkSync` failures,

## 6.5.25 — 2026-11-07


## 6.5.24 — 2026-11-06

### Fixed
- **Rust/WASM/Native binding layer int64 precision loss (issue #38 leftover)**: the WASM and Native engines previously encoded/decoded `int64` as `f64`; inserting a BigInt through the `lib/wasm_client.js` path threw a JSON serialization error, and decimal strings `> 2^53` were truncated as well. It is now consistent with the JS engine (6.5.23):

## 6.5.23 — 2026-11-06

### Fixed
- **Precision loss for 64-bit integers above 2^53 (issue #38)**: `integer` / `int` / `bigint` columns previously normalized with `Number(v)`, so values `> 2^53-1` (number or decimal string) were silently truncated to 53-bit floats; the SQL path also reported 1292 because literals were parsed as BigInt, so the two paths behaved inconsistently and both lost precision. BigInt is now supported:
### Notes
- Merging `fix/i38` kept all 6.5.22 fixes: `mysqlNum()` (MySQL string→number coercion) and `bigintExactArith()` coexist; `test` / `test:all` take the union of the test sets (including #38, #39, #40, g4).

## 6.5.22 — 2026-11-06

### Fixed
- **BETWEEN numeric bounds degenerate into lexicographic comparison (issue #39)**: `BETWEEN '9' AND '100'` previously compared as strings, and `'9' > '100'` made the result empty. Now when the column/bounds can be parsed numerically, comparison is numeric (supporting minus sign, decimals, scientific notation), while purely textual columns remain lexicographic.
### Notes
- issue #38 (BigInt serialization) was not included this time; it was fixed in [6.5.23].

## 6.5.21 — 2026-11-05

### Fixed
- **Native engine `add_column` corrupts multi-row table data (issue #22)**: `Table::add_column` used `Vec::insert` to insert in place, leaving subsequent rows' `values_start` out of sync; after adding a column to a table with >1 row, all rows after the first were silently corrupted. Now `values` is rebuilt and each `values_start` recomputed, so data is no longer corrupted.

## 6.5.20 — 2026-11-03

### Fixed

- **Native engine silently overwrites the index when inserting a duplicate value with an explicit primary key (data-corruption level)**: previously `insert({ id: already exists })` inserted a duplicate row and overwrote `pk_index`, "shadowing" the original row (`findById` could never find it again), and behaved inconsistently with the pure JS engine. Now all insert paths (`add_rows`, bulk fast/slow paths, disk loading) check `pk_index` first and throw `ER_DUP_ENTRY` (MySQL 1062) on conflict, with native error codes mapped back to `JSQL_Error`. Added 16 dual-engine regression cases.

## 6.5.19 — 2026-11-03

### Added

- **jsql 1.0.0 nostalgia compatibility layer**: added `jsql-neo/compat/v1` (`compatV1`); `V1Database` wraps `Database`, makes `createTable` / `dropTable` synchronous, mirrors `db.<table>` accessors, lets `import` infer the schema from rows and restore auto-increment primary keys, and deep-copies on `export`. 67 assertions cover memory/file modes, all 1.0.0 operators, chained queries, constraints, and export/import round-trips.

## 6.5.18 — 2026-11-03

### Fixed

- **SQL engine correctness (F1–F15)**: `LENGTH`/`OCTET_LENGTH` return UTF-8 byte counts and `CHAR_LENGTH` returns character counts; `CAST(x AS UNSIGNED)` on negatives takes modulo 2^64; `POWER(x, NULL)` returns NULL; `LEFT`/`RIGHT` with non-positive length return `''`; `LPAD`/`RPAD` cycle the padding string correctly and truncate.
- **Destructive SQL guard**: added AST-level `findDestructiveSQL()`, blocking `DROP` / `TRUNCATE` / `DELETE` / `UPDATE` without WHERE.
- **B-Tree**: `order < 4` normalized to 4, fixing duplicate separator keys / ghost entries.
- **PRIMARY KEY rejects explicit NULL**, closing a unique-constraint bypass.
- **Error messages**: `%s` replaced in a single pass, so arguments containing `%s` are no longer swallowed.
- **WASM contract**: `getTables()` / `hasTable()` are now synchronous (fixing `SHOW TABLES` reporting `tables.map is not a function`); README corrected to "a single runtime dependency `@vexify-org/yaggs`".
- **XQL**: `require('@vexify/xql')` corrected to the built-in `lib/xql`.

## 6.5.17 — 2026-10-31

### Fixed

- **Scalar function semantics (B1–B6)**: `LENGTH`/`OCTET_LENGTH` count UTF-8 bytes; `LEFT`/`RIGHT` with non-positive length return `''`; `LPAD`/`RPAD` cycle the padding and truncate precisely; `POWER`/`POW` return NULL if either argument is NULL; `CAST(-5 AS UNSIGNED)` = `18446744073709551611`. Regression suite expanded to 90 items.

## 6.5.16 — 2026-10-31

### Security

- **Safety mode defaults to a single statement**: `executeSQL` defaults to `maxStatements=1`, rejecting `DROP`/`TRUNCATE`/`DELETE`/`UPDATE` (including `WITH ... DELETE`) unless `{ allowWrites: true }` or `{ safety: false }` is passed explicitly. All statements are parsed before execution, so `SELECT 1; DROP TABLE` no longer "half-executes". Protocol servers (MySQL / mysql2 / sqlite compat / Web console) explicitly allow writes to keep clients usable.

### Fixed

- B-Tree tests called `process.exit` before the regression cases, so they never ran; fixed and added deterministic insertion/deletion rebalance cases (161 items).

## 6.5.15 — 2026-10-30

### Fixed

- **Outer qualified references in correlated subqueries** (`b.id = a.id`) resolved to NULL: the outer fallback matches bare column names.
- **`Database.updateById/updateByIds` skipped constraint validation**, allowing `UPDATE ... SET pk = NULL`; now validated.
- Added a v6.5.14 regression suite (60 items, covering C1, H1–H6, M1–M11).

## 6.5.14 — 2026-10-30

### Fixed

- **C1: B-Tree lazy deletion loses index entries** (data-corruption level) — delete first checks whether the key exists before deciding whether to rebalance, fixing unique/primary-key constraint failures.
- **H1**: PG denies by default when authentication is not configured, unless `noAuth: true`.
- **H2**: NeDB `$regex` with an invalid regex no longer matches everything.
- **H3**: scalar/correlated subqueries in `UPDATE` are materialized per row, no longer always NULL.
- **H4**: `BETWEEN` numeric comparison.
- **H5**: implicit `NOT NULL` for primary keys is enforced on all write paths (including `updateById`).
- **H6**: NULL conditions skip the B-Tree fast path.
- **M1–M12**: `%s` replacement order, row deep copy, migration length preservation, READ_COMMITTED full transaction snapshot, XOR three-valued logic, `REGEXP BINARY`, Web UI XSS escaping, star-nag status codes, plugin hook priority, XQL NULL propagation, Mongo internal field stripping, MySQL sequence fixes.

## 6.5.13 — 2026-10-29

### Fixed

- **Registry plugin auto-loading**: when the manifest `entry` is a repo-relative path (e.g. `plugins/xql/index.js`), the entry could not be matched; now supports repo-relative / root-level / `plugins/` subdirectory layouts.
- **`jsql plugin` crashes under an npm install**: added `src/` back to the publish manifest.

## 6.5.12 — 2026-10-29

### Added

- **XQL integration**: built-in `xql` plugin (`db.use('xql')`), supporting equality hash indexes and range indexes, plus pipeline syntax (`FROM t |> WHERE … |> LIMIT n`). API: `db.xql()` / `xqlLoad()` / `xqlRefresh()` / `xqlIndex()` / `xqlTables()` / `xqlCollection()` / `xqlClear()`; writes invalidate automatically. Zero extra dependencies; can also be installed via `jsql plugin install xql`.

## 6.5.11 — 2026-10-28

### Fixed

- **Boolean three-valued logic**: `TRUE AND TRUE` / `NULL AND TRUE` / `NULL OR FALSE` previously all returned 0; now evaluated per the SQL three-valued truth table.
- **Duplicate column names in CREATE TABLE** now throw `Duplicate column name`, instead of silently dropping columns.
- **Invalid JSON/JSONB values** are validated with `JSON.parse` in both engines, throwing `Truncated incorrect object value`.
- **ORDER BY on a non-existent column** throws `no such column` (except aliases / ordinal positions).
- **Huge integer serialization**: BigInt is recursively converted to strings, fixing `Do not know how to serialize a BigInt`.

## 6.5.10 — 2026-10-28

### Fixed

- **ORDER BY alias / ordinal position** (non-grouped path) now sorts correctly.
- **String comparison is consistent with LIKE** (default utf8mb4_general_ci, case-insensitive); added `BINARY expr` to force case sensitivity.
- **UPDATE ... ORDER BY ... LIMIT** implemented symmetrically with DELETE.
- **date ± INTERVAL n UNIT** syntax now parses and computes correctly (month-end clamping).

## 6.5.9 — 2026-10-27

### Fixed

- **Large-table aggregation crash**: `MIN`/`MAX` no longer use `Math.min(...arr)` to spread large arrays (which exceeds V8 argument limits with RangeError); switched to a loop.
- **Deep JSON stack overflow**: `JSON_DEPTH` now uses an explicit stack iteration.
- Over 10 places that used `push(...)` on large arrays in Mongo `$min`/`$max`, B-tree, grouping, export, etc. switched to `for...of`, removing reliance on argument limits.

## 6.5.8 — 2026-10-26

### Security / Fixed

- **Protocol-layer hardening**: parse length caps for Redis/PG and a Mongo wire frame length limit; port-in-use is reported via callback instead of crashing the process.
- **Native module download**: verify SHA256SUMS, limit redirect depth, and don't forward proxy credentials on cross-origin redirects; added linux x64/arm64 musl prebuilt artifacts.
- **Plugin install**: validate plugin names and tar manifests, reject path traversal/links, and use `execFileSync` to avoid shell injection.
- **JS sandbox**: `mod.js` and SQLite UDFs run in a restricted vm by default; host capabilities require explicitly setting `JSQL_ALLOW_UNSAFE_*`.
- **Migration export**: `exportToFile` writes in paginated streaming fashion, avoiding reading the whole table into memory.
- Fixed MySQL binary resultset NULL bitmap, PG `$n` parameter binding, MultiServer cross-protocol shared engine, and other correctness issues.

## 6.5.7 — 2026-10-24

### Fixed

- Removed the `.php` suffix from star-nag OAuth URLs (`/start.php` → `/start`, `/result.php` → `/result`).

## 6.5.6 — 2026-10-24

### Performance

- **Native primary-key point lookups / updates by primary key drop from O(n) to O(1)**: Rust `find_rows` / `update_by_filter` / `remove_by_filter` take the `pk_index` hash when they see "auto-increment integer primary key = integer"; `_findRawById` / `_seqIdByPk` call `jsqlFindById` directly. Measured on 200k rows: PK point lookups ×500 **512.6ms → 6ms**, `updateById` ×200 **201.4ms → 7ms**.
- **Native bulk insert now takes the binary cross-N-API path**: homogeneous batches of 200k rows **700ms → 365ms**, 500k rows **812ms** (roughly on par with better-sqlite3); heterogeneous batches fall back to the JSON path.
- `_assertNoKeyConflictSync` no longer pulls the whole table into JS; registers a process `exit` hook to flush synchronously before exit, fixing lost writes when `updateById`/`removeById` is followed by a direct exit.

## 6.5.5 — 2026-10-24

### Performance

- **WASM `updateById` no longer exports the whole table**: it only checks the primary-key/UNIQUE columns actually present in updateData and returns immediately if untouched; 100k rows **590ms → 0.8ms/call** (about 740×), 10k rows 13.6ms → 0.10ms.

## 6.5.4 — 2026-10-21

### Changed

- CLI prompts (`jsql star` and the startup nag) are now bilingual short sentences in Chinese and English; the OAuth callback page copy is unified to English.

## 6.5.3 — 2026-10-21

### Fixed

- **`jsql star` falsely reporting an `undefined` authorization result**: now determined from the state file's own status (only `done/denied/error` are terminal), and CLI polling only accepts done with a boolean `starred`; `callback.php` adds idempotency, reusing the stored result for repeated requests.

## 6.5.1 — 2026-10-21

### Added

- **Single port, four protocols**: `jsql serve` starts a protocol-sniffing gateway by default, with MySQL / PostgreSQL / MongoDB / Redis sharing one port and the same `Database`; `--mysql-only` falls back to serving MySQL only.
- MongoDB `OP_MSG` supports kind 1 document sequences (`insertMany`).
- Added `test/multiprotocol.test.js` (14 items: four-protocol handshake + CLI startup, no external drivers required).

### Fixed

- **MongoDB protocol stack receives no messages at all**: the message loop erroneously called the global `process()`.
- Mongo dispatch code missed `await` on async engine methods (`find`/`insert`/`updateByIds`/`removeByIds`).
- Mongo standalone mode picks the engine by `$db`, consistent with the multi-protocol gateway.
- `_patchRows`/`_removeRows` for collections without a primary key use deep `_rowKey` matching.
- Fixed and re-enabled `test/mongo-group.test.js`, previously marked broken in CI.

## 6.5.0 — 2026-10-19

### Added

- **CLI startup star prompt** and the **`jsql star` subcommand**: once starred it is silenced forever, other commands show a prompt (later beta.5 removed throttling and auto-opening the browser); configured in `~/.jsqlmr`, `JSQL_NO_STAR_NAG=1` silences it, and it never blocks commands.

### Docs

- Corrected three README statements that didn't match the implementation: single-port four protocols was not yet implemented (at the time), the `./wasm` import entry didn't exist, and the `NativeJSQL` export name was wrong.

## 6.4.9 — 2026-10-19

### Fixed

- **Pure JS and Native disagree on recognizing schema field names (silent correctness bug)**: with the `primary_key` / `auto_increment` underscore forms, pure JS didn't generate auto-increment ids, and `findById` mismatched without error. `lib/table.js` now accepts both camelCase and underscore.

## 6.4.8 — 2026-10-19

### Performance

- **Native `updateById` / `updateByIds` reduced from full table scan to O(1)**: conflict checks first compute the primary-key/UNIQUE columns actually touched and return immediately if untouched. 200k rows **246–507ms → 1.52ms**.

## 6.4.7 — 2026-10-19

### Fixed

- **B-Tree structural corruption: `remove()` doesn't update ancestor separator-key copies**, which can cause duplicate separator keys, wrong query results/data loss. Added `_fixSeparators` to rebuild separator keys top-down; fixed-seed regression case.

## 6.4.6 — 2026-10-19

### Fixed

- B-Tree fuzzing now uses a fixed seed (`XQL_BTREE_SEED`) and records failure reasons, exposing the real bug that internal node keys were not kept sorted (structural corruption).

## 6.4.5 — 2026-10-19

### Fixed / Docs

- Fixed many false failures caused by missing `await` in `native.test.js` and `regress-5.1.0.js`; native tests moved back into the default `npm test`.
- Docs corrections: the `js` engine is an explicit option, not an automatic fallback; `serve` at the time implemented only MySQL; "four protocols" was actually "one and a half".

## 6.4.4 — 2026-10-18

### Performance

- **SQL execution path 2–3× faster**: when a single table has no JOIN, per-row `_prefixRow` is skipped; ORDER BY comparators and SELECT projection are pre-parsed at compile time. 100k rows `SELECT COUNT(*)` 41ms → 14ms.
- **Filter predicate compilation (`_compileMatcher`)**: point lookups 13.86ms → 0.96ms (14.4×), range scans 21.84ms → 2.02ms (10.8×), `LIKE` ×300 about 3900ms → 6ms. Differential fuzzing over 4000 queries shows zero deviation.

### Fixed

- `IN` lists containing NULL failed entirely; `NOT IN` three-valued logic corrected.
- Window function default frame implemented per the SQL standard (`ORDER BY` → cumulative RANGE frame).
- `d->>'$.name'` always returned null; `->` / `->>` support both JSONPath and plain key names.
- Completed 6 scalar functions that silently returned null: `ASCII` / `CHAR` / `SPACE` / `FIELD` / `ELT` / `JSON_ARRAY_LENGTH`.
- Revived `test/extra-coverage.test.js` (68 items), which had never run.

## 6.4.0 — 2026-10-17

### Added

- **`ALTER TABLE ... RENAME TO` / `RENAME COLUMN` / `DROP INDEX` now actually take effect** (previously silently returned `ok:true` with no operation).
- Plugin registry CLI (`jsql plugin install`), Unicode identifiers and hexadecimal literals, `SAVEPOINT` / `ROLLBACK TO` / `RELEASE`, recursive CTEs.
- hook abort semantics (`return false` / `throw` take effect), DELETE on tables without a primary key matches by content, protocol sniffing, supply-chain hardening (B1–B5).

### Fixed

- Fixed a batch of issues: JSON path parsing, B-Tree `borrowFromLeft` parent key, ORDER BY NULL, BTree numeric-prefixed keys, BigInt LIMIT, subquery depth limit, UPDATE safety warnings, etc.

## 6.3.11 – 6.3.25 — 2026-10-12 ~ 10-13

Large batch of bug fixes (P0/P1/P2/P3), mainly covering:

- Storage / WAL: WAL recovery, live references, `updateById` constraint validation, `truncate` soft delete, file lock TOCTOU.
- SQL: shifts and unary minus, non-numeric arithmetic, `SELECT *` and JOIN column handling, ALTER, DDL cache, foreign key RESTRICT, `UNION` deduplication, SELECT order, `STRLEN` by UTF-8 bytes.
- Redis / PG / Mongo: `WRONGTYPE`, `lrange` bounds, deleting a key for an empty list, `delete`/`dropDatabase`, lenenc `0xfe` 8 bytes, protocol-layer path traversal.
- Compat layers: MySQL connection pool, Date overflow validation, nedb comparison, `escapeValue` double escaping.
- Performance: `insertMany` optimization.

## 6.3.10 — 2026-10-10

- fix(mongo): complete `$group` aggregation — field-level sum/avg/min/max/first/last
- fix: mysql_server / redis_server / multiserver / tui resource leaks
- fix: nedb_compat error swallowing, `limit=0` boundary
- fix: `mod.js` path traversal protection
- fix: MySQL binary result set NULL row handling, column name `String()` wrapping
- docs: long README split into modular `doc/` pages; added jsql.vexify.top deployment instructions

## 6.3.7 – 6.3.9 — 2026-10-10

- Fixed 15 bugs (B-Tree cleanup, timer leaks, signal handling, `truncate` soft delete, `lrange` bounds, `insertMany` performance, file lock TOCTOU, JOIN field conflicts, etc.)
- Added `DROP INDEX`, recursive CTEs (`WITH RECURSIVE`)

## 6.3.6 — 2026-10-05

### Performance

- **WHERE equality conditions pushed down to the storage layer, primary-key point lookups 420× faster** (P0): `SELECT * FROM t WHERE id = 12345` 88ms → 0.21ms; all three paths SELECT / UPDATE / DELETE optimized. Only equality and AND chains are pushed down; OR/range/IN/functions/subqueries stay as before.

### Fixed

- **Batch delete on tables without a primary key deleted the wrong rows** (data-corruption level)
- **UPDATE changing primary-key/unique columns didn't validate conflicts**
- **`+` silently did string concatenation** → corrected to MySQL/SQLite arithmetic semantics
- **Aggregate functions couldn't participate in arithmetic** (e.g. `SELECT SUM(sal)/COUNT(*)`)
- Under a real install of `require('jsql-neo')`, `updateById` constraint exceptions missed `await`

## 6.3.5 — 2026-10-05

- Core stability fixes (found under stress testing in a real Linux environment)
- Multi-protocol server stability improvements

## Earlier versions

See the full changelog [../CHANGELOG.md](../CHANGELOG.md).
