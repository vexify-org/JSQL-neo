# Open ISSUE Fix Progress and TODO List

> Repository: vexify-org/JSQL-neo · As of: 2026-12-20 · Current version: **v6.11.1-rc.3**
>
> **Current status: only 1 open ISSUE remains in the repository** (#744 is a chat post, not a defect; #718 / #719 were fixed in v6.11.1-rc.3 and closed on 2026-12-21).
> This page keeps the fix details for the batch of issues from before 2026-11; for later versions (6.9.0 → 6.11.1-rc.3, including #587 / #122 / #718 / #719), see the [CHANGELOG](../CHANGELOG.md).
> New open issues are tracked on the GitHub repository and are no longer mirrored here.
>
> Note: since 2026-11-23 the bot has had issue write permission, and all fixed ISSUEs have been closed through the API.
> **2026-12-20 exception**: in this session the GitHub MCP connector serialized all integer parameters (`issue_number` / `perPage` / `page`)
> into strings, so every write operation requiring `issue_number` was rejected by schema validation
> (`must be number`) — this is a connector-side defect, not a calling-convention issue. The fix code has landed in the repository,
> and the closing was instead performed on 2026-12-21 by pushing commits with `Closes #718` / `Closes #719` over SSH (see "Closed" below).

---

## 1. Fixed (47)

| Version | ISSUE | Summary |
|---|---|---|
| v6.11.1-rc.3 | #718 | Result envelope no longer pierces lazy projection (`{...r}` spread / BigInt finalization / rowCount — three places that triggered the getter) |
| v6.11.1-rc.3 | #719 | memory(WASM) row-fetch gap narrowed from 3.87× to 1.09× (resolved together with #718) |
| v6.8.9 | #314 | Strict integer validation of the `LPOP`/`RPOP` count argument in Redis |
| v6.8.9 | #317 | Invalid REGEXP/RLIKE patterns normalized to a SQL error (1139) |
| v6.8.9 | #318 | LPAD/RPAD return NULL as a whole when the padding string is NULL |
| v6.8.9 | #319 | `Cache` TTL cleanup timer `unref()` |
| v6.8.9 | #321 | legacy file-mode autosave timer `unref()` |
| v6.8.10 | #312 | Mongo `$group` gains `$push` / `$addToSet` accumulators |
| v6.8.10 | #313 | Redis `EXPIRE` supports `NX`/`XX`/`GT`/`LT` |
| v6.8.10 | #315 | Mongo `listIndexes` reports `nsNotFound`(26) for a non-existent collection |
| v6.8.10 | #316 | Mongo `find` with a negative `limit` fetches a single batch by absolute value |
| v6.8.10 | #320 | `encryptKey` length validated in bytes (16/24/32) |
| v6.8.11 | #243 | `CAST(... AS SIGNED/UNSIGNED)` parses exactly with BigInt + supports scientific notation |
| v6.8.11 | #245 | UNIQUE / PK / composite UNIQUE unified on case-insensitive semantics |
| v6.8.11 | #246 | Child-table foreign key references rewritten after parent `RENAME TO`; dangling references are no longer silently accepted |
| v6.8.11 | #288 | `SUBSTRING(str, negative offset out of range)` returns an empty string |
| v6.8.11 | #289 | `INSERT(str,pos,len,newstr)` splits by code point (no longer splits emoji) |
| v6.8.12 | #284 | Mongo BSON integers encoded as Int32/Int64 (Double only for floats) |
| v6.8.12 | #285 | Mongo BSON Binary writes only 1 byte of subtype; round-trips are no longer corrupted |
| v6.8.12 | #290 | Bitwise NOT `~` switched to 64-bit unsigned semantics (`~0` = 18446744073709551615) |
| v6.8.12 | #291 | `GROUP BY` / `PARTITION BY` keys normalized by SQL type (`1` and `'1'` land in the same group) |
| v6.8.12 | #292 | `ORDER BY` compares mixed number/string values numerically (`'10'/2/'1'` → 1,2,10) |
| v6.8.13 | #301 | Timeout added to HTTP client data requests (30s default, configurable via `timeoutMs`) |
| v6.8.13 | #302 | NeDB compatibility layer gains `removeIndex` / `getIndexes` (including callback signatures) |
| v6.8.13 | #303 | Plugin hook return values written back to the arguments per the `PLUGINS.md` contract |
| v6.8.13 | #304 | `Cache.expire` with a negative value reports `invalid expire time` |
| v6.8.13 | #305 | Unique-conflict error messages assembled uniformly with the `ER_DUP_ENTRY` template |
| v6.8.14 | #248 | Batch `ON DUPLICATE KEY UPDATE` with multiple rows for the same key accumulate in row order (1+2+3=6) |
| v6.8.14 | #249 | `UPDATE t SET col = DEFAULT` resets to the column default |
| v6.8.14 | #250 | `db.updateById()` and `db.update()` go through the same constraint validation (no longer bypassing NOT NULL) |
| v6.8.14 | #251 | String `check: 'a > 0'` in the JS table-creation API actually takes effect |
| v6.8.14 | #252 | `ADD COLUMN ... NOT NULL` fills existing rows with the type's implicit default |
| v6.8.15 | #259 | Directory mode replays the WAL on reopen with `wal: true` (commits made before a crash are no longer lost) |
| v6.8.15 | #260 | Directory mode supports `encryptKey` at-rest encryption (`.jsql` data blocks + `meta.json`) |
| v6.8.15 | #262 | Corrupted table files report `ER_TABLE_CORRUPT` explicitly; no more "ghost tables" |
| v6.8.15 | #263 | WAL flush failures are exposed through the `error` event and recorded in `_walError` |
| v6.8.15 | #264 | sqlite compatibility layer `db.exec()` supports multiple statements |
| v6.8.16 | #255 | Mongo `insert` honors the `ordered` option (aborts this batch after a conflict) |
| v6.8.16 | #256 | `FROM_UNIXTIME(NULL)` returns NULL |
| v6.8.16 | #257 | `UNIX_TIMESTAMP(NULL)` returns NULL |
| v6.8.16 | #266 | Column-level `DECIMAL(p,s)` scale takes effect (exact rounding, no floating-point error) |
| v6.8.16 | #270 | Writing decimals to integer columns rounds per MySQL semantics (`1.9→2`, `-1.5→-2`) |
| v6.8.17 | #253 | `mysql_compat` multi-statement returns **all** result sets |
| v6.8.17 | #254 | PG `Describe`/`Close` statement-name parsing off-by-one fixed |
| v6.8.17 | #261 | Columnar fast path WHERE gains SQL three-valued logic, matching the row-store path item by item |
| v6.8.17 | #268 | `AUTO_INCREMENT` column inserts of `0`/`NULL` get sequence values assigned by the engine |
| v6.8.17 | #269 | `INSERT IGNORE` downgrades ignorable errors to warnings and skips only that row |
| v6.8.18 | #286 | Redis `SET` specifying both `EX`/`PX` reports a syntax error |
| v6.8.18 | #287 | Redis ZSET prototype-chain-named members count/store correctly |
| v6.8.18 | #280 | Mongo `count` supports `skip` |
| v6.8.18 | #281 | Mongo `listIndexes` preserves index direction |
| v6.8.18 | #310 | PG wrong password returns SQLSTATE `28P01` |
| v6.8.19 | #272 | MySQL invalid COM_INIT_DB returns ERR_Packet |
| v6.8.19 | #274 | MySQL errno/SQLSTATE fallback mapping |
| v6.8.19 | #308 | PG DDL CommandComplete tag |
| v6.8.19 | #309 | PG parameterless Describe paramCount=0 |
| v6.8.19 | #311 | PG BOOLEAN typlen=1 |
| v6.8.20 | #296 | sqlite columns() declared types |
| v6.8.20 | #297 | sqlite empty/whitespace SQL uniformly treated as a no-op |
| v6.8.20 | #306 | MySQL ColumnDefinition schema fields |
| v6.8.20 | #279 | Mongo $push $position/$slice |
| v6.8.20 | #282 | Mongo $unwind preserves scalars |
| v6.8.21 | #271 | MySQL column flags |
| v6.8.21 | #275 | PG CancelRequest |
| v6.8.21 | #276 | PG Bind parameter-count validation |
| v6.8.21 | #278 | Mongo find batchSize/getMore |
| v6.8.21 | #283 | Mongo unknown aggregation stage reports an error |
| v6.8.22 | #265 | sqlite nested transactions via SAVEPOINT |
| v6.8.22 | #267 | VARCHAR length counted by code point |
| v6.8.22 | #273 | MySQL prepare column metadata |
| v6.8.22 | #294 | WASM stop/start metadata cleanup |
| v6.8.22 | #307 | MySQL COM_FIELD_LIST |
| v6.8.23 | #258 | Multi-row scalar subquery reports 1242 |
| v6.8.23 | #293 | JSON aggregation |
| v6.8.23 | #298 | TUI emoji width |
| v6.8.23 | #299 | TUI escaped quotes |
| v6.8.23 | #300 | TUI history file |
| v6.8.24 | #247 | WASM fallback persistence |
| v6.8.24 | #277 | PG binary result format |
| v6.8.24 | #295 | Default file lock |
| v6.8.25 | #322 | CASE subexpression |
| v6.8.25 | #323 | Window expressions |
| v6.8.25 | #324 | YEARWEEK default mode |
| v6.8.25 | #325 | DECIMAL negative rounding |

---

## 2. Closed (2, 2026-12-21)

The **code fixes for the following ISSUEs have been merged into the repository and released**; they were originally scheduled to be closed by the bot, but were not auto-closed because of the 2026-12-20 GitHub MCP
connector defect (integer parameters serialized into strings, so `issue_number` could not be passed).
They were closed on 2026-12-21 by pushing commits with `Closes #718` / `Closes #719` over SSH (`6dc75a6`):

| ISSUE | Version | Summary | Reason for closing |
|---|---|---|---|
| #718 | v6.11.1-rc.3 | Intermediate row objects in large materialized result sets are not released along with references | The result envelope no longer pierces lazy projection; 100k-row scan 309.74ms → 147.41ms, RSS 288MB → 250MB |
| #719 | v6.11.1-rc.3 | memory(WASM) row fetch 3.87× slower than disk | Resolved together with the JS-layer fix for #718; the gap between the two modes narrows to 1.09× (memory 145.06ms is now slightly faster than disk 158.21ms) |

There is also one non-defect ISSUE:

| ISSUE | Disposition |
|---|---|
| #744 | "chat room" — a pure chat post (the body is just `@aqeelat Are you still there?`), with no reproduction steps and no labels. Recommend closing or deleting it directly; no need to track it as a defect. |

> The 35 previously listed TODOs (data correctness / MySQL wire protocol / PG wire protocol / Mongo / TUI / compatibility)
> have each been fixed by the upstream audit batches in 2026-12; only the 1 open ISSUE above (#744) remains in the repository.

---

## 3. Confirmed **Not Changing** (issue description conflicts with official MySQL semantics)

The "expectations" in these two issues are the opposite of the official MySQL 8.0 definition; the current implementation matches the official semantics, and changing it would introduce a regression.
Recommend closing them on GitHub with a note on the rationale.

| ISSUE | Issue expectation | Official MySQL 8.0 definition | Current implementation |
|---|---|---|---|
| #242 | `LOG(100,10)` = 2 (`LOG(X, B)`) | `LOG(B, X)` — the first argument is the **base**. `LOG(2,65536)` = 16 | `log(args[1]) / log(args[0])`, i.e. `LOG(B,X)`, **matches the official semantics** |
| #244 | `INSERT('abc',0,2,'X')` = `'X'` | "Returns the original string if pos is outside the length of the string"; `pos=0` returns `'abc'` | Returns the original string when `p < 1`, **matches the official semantics** |

References:
- MySQL 8.0 Reference Manual — 12.8.2 Mathematical Functions (`LOG(X)` / `LOG(B, X)`)
- MySQL 8.0 Reference Manual — 13.6.4 String Functions (`INSERT(str,pos,len,newstr)`)

---

## 4. Fix Cadence and Engineering Conventions

### Release cadence
One batch per 5 ISSUEs; for each batch:
1. Fix + add regression tests (`test/issue-<range>.test.js`)
2. Run the tests (**run batch by batch, one process per file, to avoid a single process chaining 190+ files and causing an excessive memory peak**):
   `node -e "..."` extracts the file list from `scripts.test` in `package.json` → `split` into shards →
   `while read f; do node "$f"; done` for each shard, judging by exit code / failure keywords
3. `node scripts/release.js <version>` + `npm run check:release` + commit + tag + push

### New regression test files
| File | ISSUEs covered |
|---|---|
| `test/issue-718-719.test.js` | #718 #719 |
| `test/issue-314-321.test.js` | #314 #317 #318 #319 #321 |
| `test/issue-312-320.test.js` | #312 #313 #315 #316 #320 |
| `test/issue-243-289.test.js` | #243 #245 #246 #288 #289 |
| `test/issue-284-292.test.js` | #284 #285 #290 #291 #292 |
| `test/issue-301-305.test.js` | #301 #302 #303 #304 #305 |
| `test/issue-248-252.test.js` | #248 #249 #250 #251 #252 |
| `test/issue-259-264.test.js` | #259 #260 #262 #263 #264 |
| `test/issue-255-270.test.js` | #255 #256 #257 #266 #270 |
| `test/issue-253-269.test.js` | #253 #254 #261 #268 #269 |
| `test/issue-280-310.test.js` | #280 #281 #286 #287 #310 |
| `test/issue-272-311.test.js` | #272 #274 #308 #309 #311 |
| `test/issue-279-306.test.js` | #279 #282 #296 #297 #306 |
| `test/issue-271-283.test.js` | #271 #275 #276 #278 #283 |
| `test/issue-265-307.test.js` | #265 #267 #273 #294 #307 |
| `test/issue-258-300.test.js` | #258 #293 #298 #299 #300 |
| `test/issue-247-295-277.test.js` | #247 #277 #295 |
| `test/issue-322-325.test.js` | #322 #323 #324 #325 |

### Coding conventions (lessons learned)
- **The working tree uses CRLF** (`core.autocrlf=true`): replacements matching file content with a literal `'\n'` fail silently.
  Always write `\r?\n` in regexes; when constructing a negative case fails, it must throw explicitly, never let "the counterexample was not built → assertion falsely green" happen.
- **`const` has a TDZ**: module-level constants referenced by functions earlier in the file must be declared first.
- **BigInt return type**: after CAST / bitwise operations switched to BigInt, small values become strings and must be converted back to `Number` within the safe-integer range.
- **Plugin hook write-back**: when writing the return value back, if the original argument is an array and the return value is a scalar, the array argument gets replaced by a scalar
  → the caller's `arr.map` crashes. The write-back rule must be "original argument is an array → accept only array return values".
- **Error code shape**: `JSQL_Error.code` is a **numeric** errno (such as 3819), not the string `ER_XXX`;
  when determining ignorable errors, both shapes must be supported.
- **Lazy getters are pierced by object spread** (#718): `{ ...r }` **invokes** enumerable getters.
  To preserve laziness, you must copy property by property with `defineProperty` using the property descriptors.
  Likewise, `Array.isArray(obj.rows)`, `if (obj.rows)`, and `obj.rows.length` all trigger the getter —
  detecting laziness must use `Object.getOwnPropertyDescriptor(obj, 'rows').get`,
  not "read it and see whether it's an array".
- **There is no unified finalization point once made lazy**: finalization logic like `finalizeResultBigInts`, which "walks the result uniformly to normalize it",
  forces materialization as soon as it reads `rows`. Normalization must follow materialization (each runs once — inside the getter / on derivation),
  otherwise you read un-normalized values (BigInt makes `JSON.stringify` throw outright).
- **Memory-delta assertions are unreliable**: asserting "this step materialized N MB" using differences in `process.memoryUsage().heapUsed`
  gets skewed by GC jitter (a -6MB negative delta was observed in practice). Detect "was it materialized" with **structural** means —
  count calls to a wrapped projection function rather than comparing memory.
- **WeakRef liveness checks must span a macrotask**: `deref()` keeps the target alive within the same synchronous turn,
  so you must `await sleep()` before reading again, otherwise the "object has been collected" conclusion is false.
- **GitHub MCP integer parameters**: in this session the connector serialized `issue_number` / `perPage` / `page`
  entirely into strings, so schema validation directly reported `must be number`, making every write operation that needs an issue number
  unavailable (the read operation `list_issues` is unaffected). No need to retry repeatedly on this error — it is a connector defect.

### Principles
- Never degrade silently: fix it if you can; if you can't, report an explicit error / emit an event, never swallow it silently.
- Consistent constraint semantics: uniqueness and equality comparisons must use the same folded key (`uniqueCompareKey`).
- Unified type normalization: group keys, sort keys, and comparators share `sqlNumericCoerce` / `sqlGroupKeyNormalize`.
