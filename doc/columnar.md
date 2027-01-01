# Columnar (One-Click Conversion)

> Corresponds to version **v6.11.7**. Columnar storage is an **in-process query acceleration view**, not an on-disk storage format.

## One-Click Conversion

```js
const { Database } = require('jsql-neo');
const db = new Database('./data/app.json');
await db.start();          // Loaded when Database opens; there is no loadDatabase()

db.convertToColumnar('events');
// → { table: 'events', engine: 'columnar', rows: 100000, columns: 4 }

db.convertToRow('events');       // convert back to row storage
db._tables.events.isColumnar();  // true / false
```

No need to build indexes or rewrite queries: after conversion, the same `SELECT` automatically uses the columnar path.

## Which Queries the Fast Path Covers

Columnar storage has three fast paths, all of which "scan by column without building row objects". The eligibility conditions are as follows (all strictly defined; if any one is not met, the query falls back to the general row path — the fast path is only allowed to be faster, never to change results):

| Path | Eligibility conditions |
| --- | --- |
| **Scan / projection** | Single table; no `WHERE` / `GROUP BY` / `HAVING` / `DISTINCT`; projections are simple column references or `*`; if `ORDER BY` is present it must be a **single key + with LIMIT**; the database has no `beforeFind` / `afterFind` hooks |
| **Aggregation** | Single table, no `JOIN`; projections are **all** `COUNT` / `SUM` / `AVG` / `MIN` / `MAX`; no `HAVING` / `DISTINCT` / `LIMIT` |
| **GROUP BY** | Single table; 1~N grouping key columns; projection = grouping columns + aggregates; no `HAVING` / `DISTINCT`; `ORDER BY` at most a single key on output columns; `LIMIT` / `OFFSET` supported |

`WHERE` supports `column OP literal`, `IN` / `NOT IN`, `BETWEEN` / `NOT BETWEEN`,
`IS [NOT] NULL`, and their nested `AND` / `OR` combinations. When a participating value is `NULL`, SQL
three-valued logic applies (`NULL IN (...)` and `NULL BETWEEN` both count as no match).

The scan path with `ORDER BY ... LIMIT` sorts only an index array and materializes only the first K rows; ties are broken
by the original subscript, equivalent to the stable semantics of `Array.prototype.sort`, so results are byte-for-byte identical to "full sort then slice".

### Cases That Actively Fall Back to the General Path

- The table has `NULL` grouping keys — `String(null) === 'null'` would incorrectly merge the `NULL` group with the
  `'null'` string group;
- `COUNT(DISTINCT x)` / `SUM(DISTINCT x)`;
- Non-simple column references (`SUM(a + b)`);
- `GROUP BY ... ORDER BY` with multiple keys, or a sort key that is not among the output columns;
- A columnar table participates in a `JOIN` (the whole query takes the row path);
- A find hook is registered.

## Use Cases and Limitations

**Good for**: bulk import → convert → repeated scans / aggregations (read-heavy, write-light OLAP scenarios, long-running services).

| Limitation | Reason |
| --- | --- |
| Any write invalidates the columnar form | `_rows` is the single source of truth; the columnar form is just a derived cache. After a write it automatically falls back to row storage and needs to be converted again — this way you never read two inconsistent copies of the data. |
| Not persisted | The columnar form is not written into `db.json`. After a process restart you need to run `convertToColumnar` again. |
| `JOIN` gets no benefit | When a columnar table participates in a JOIN, the whole query falls back to the row path. This is a known gap in 6.7.0. |
| The scan path is not enabled when find hooks exist | Avoids `beforeFind` / `afterFind` silently not firing. |

## Benchmarks: Real Comparison with DuckDB

Same 100k rows × 4 columns dataset, same queries, average of 5–10 runs each (Windows / Node 22, in a single process):

| Query | jsql row storage | jsql columnar | DuckDB | Comparison |
| --- | --- | --- | --- | --- |
| `SELECT id LIMIT 10` | 1.8ms | **0.1ms** | 0.6ms | 5.8x faster |
| `SELECT id` (100k rows) | 34.2ms | **26.3ms** | 70.3ms | 2.7x faster |
| `SELECT * LIMIT 10` | 3.7ms | **0.1ms** | 0.5ms | 6.5x faster |
| `SUM(score)` | 29.0ms | **2.6ms** | 0.5ms | 4.7x slower |
| `COUNT(*) WHERE age>30` | 30.6ms | **1.0ms** | 0.5ms | 2.0x slower |
| `GROUP BY age` | 57.6ms | **5.6ms** | 0.9ms | 6.2x slower |
| `ORDER BY age LIMIT 10` | 32.2ms | **11.7ms** | — | 2.7x within columnar |

**The conclusions should be read separately**:

- **Small results / point lookups**: jsql is faster (2.7~6.5x). In-process, with no fixed overhead of a SQL execution engine;
  DuckDB pays parsing and scheduling cost on every query.
- **Aggregation / grouping**: still **2~6x** slower. Compared with before 6.7.0 (36~70x) the gap has narrowed by an order of magnitude,
  but **it does not surpass DuckDB, nor do we claim it does** — theirs is a native vectorized engine.
- **Aggregation after JOIN**: not optimized; the whole query takes the row path, and the gap is larger than for in-table aggregation.
- The remaining gap is mainly in allocation for group bucketing and JIT efficiency of floating-point loops; closing it further requires lower-level implementations.

Reproduce: `npm i duckdb --no-save && node scripts/bench-columnar.js`
(duckdb is an optional dependency; when not installed, only the jsql numbers on both sides are reported).
