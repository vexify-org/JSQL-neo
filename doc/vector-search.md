# Vector Search

> Applies to **v6.12.0**.

JSQL-NEO 6.12 adds **AI-ready vector search** built into the SQL engine: a first-class `VECTOR(n)`
column type, distance/similarity functions usable anywhere an expression is allowed (SELECT,
WHERE, ORDER BY, GROUP BY), and a one-call JS API (`db.vectorSearch`) for k-nearest-neighbour
lookups.

It works everywhere the SQL engine runs: in-memory, file/WAL, hybrid/disk, and the WASM/native
clients (values travel as JSON array text, the same wire representation any client can send).

## Quick start

```sql
CREATE TABLE docs (
  id INT PRIMARY KEY,
  title TEXT,
  embedding VECTOR(3) NOT NULL
);

INSERT INTO docs VALUES
  (1, 'cat', '[1, 0, 0]'),
  (2, 'dog', '[0, 1, 0]'),
  (3, 'cow', '[0.9, 0.1, 0]');

-- k-nearest-neighbour query
SELECT id, title,
       VECTOR_DISTANCE(embedding, '[1,0,0]', 'cosine') AS dist
FROM docs
ORDER BY dist
LIMIT 2;
-- [1, 'cat', 0] [3, 'cow', 0.0061...]

-- distance threshold in WHERE (NULL values never match)
SELECT id FROM docs WHERE VECTOR_DISTANCE(embedding, '[1,0,0]', 'l2') < 0.5;
```

From JavaScript, pass arrays (or typed arrays) directly — they are validated and stored as the
canonical JSON array string:

```js
const { Database } = require('jsql-neo');
const db = new Database(':memory:');
await db.query('CREATE TABLE docs (id INT PRIMARY KEY, embedding VECTOR(3))');
await db.insert('docs', { id: 1, embedding: [0.6, 0.8, 0] });

const hits = await db.vectorSearch('docs', 'embedding', [1, 0, 0], {
  k: 5,               // default 10
  metric: 'cosine',   // 'cosine' (default) | 'l2' | 'inner' (alias 'dot')
  filter: { kind: 'article' }, // optional row filter (any find() filter)
});
// => [{ row: { id: 1, embedding: '[0.6,0.8,0]' }, distance: 0.2... }, ...]
```

## Column type `VECTOR(n)`

- `n` (dimension) is required: `VECTOR(3)`; `VECTOR` without a dimension is rejected at DDL time.
- Accepted input on INSERT / UPDATE / parameter binding:
  - a JSON array string: `'[0.1, 0.2, 0.3]'`
  - a JS array / `Float64Array` / `Float32Array` (JS API)
- Every element must be a finite number. The dimension must equal `n`.
- The stored value is the canonical compact JSON array string, e.g. `[0.1,0.2,0.3]`.
  `NULL` is allowed unless `NOT NULL` / constraint says otherwise.
- Errors:
  - `ER_VECTOR_DIMENSION` — wrong number of dimensions
  - `ER_VECTOR_INVALID` — malformed JSON / non-numeric / non-finite element
  - `1292 ER_TRUNCATED_WRONG_VALUE` — a non-vector scalar (e.g. an integer) written to the column

## Vector functions

All functions accept either a JSON array string or a JS array, return `NULL` when any argument is
`NULL`, and raise `ER_VECTOR_DIMENSION` if the two vectors have different dimensions.

| Function | Result |
|---|---|
| `VECTOR_DISTANCE(a, b[, metric])` | distance; **lower = closer**. `metric`: `cosine` (default, `1 - cos`), `l2` (Euclidean), `inner` / `dot` (negative inner product, pgvector `<#>` convention) |
| `COSINE_SIMILARITY(a, b)` | cosine similarity in `[-1, 1]` (`0` if either vector has zero norm) |
| `COSINE_DISTANCE(a, b)` | `1 - COSINE_SIMILARITY(a, b)` |
| `L2_DISTANCE(a, b)` | Euclidean distance |
| `INNER_PRODUCT(a, b)` | raw dot product (positive, larger = more similar) |
| `VECTOR_NORM(a)` | Euclidean norm |
| `VECTOR_DIMS(a)` | number of dimensions |

An unknown metric name raises `ER_VECTOR_METRIC`.

## Semantics and limits

- **Exact search, no approximate index yet.** `ORDER BY <distance> LIMIT k`, `WHERE <distance> <
  threshold` and `db.vectorSearch()` all scan the candidate rows and compute distances exactly in
  Float64. Cost is `O(rows × dims)` per query; there is no HNSW/IVF ANN index in 6.12.
- `db.vectorSearch()` ranks rows with the same code path as the SQL functions, so SQL and JS
  results agree exactly. Ties are broken by input row order (stable sort).
- Rows whose vector column is `NULL` are skipped by `db.vectorSearch()` and yield `NULL` distance
  (therefore excluded) in `WHERE` conditions.
- Vector values are stored as text in the normal row store, so snapshot/WAL persistence, export/
  import, and wire-protocol result sets (MySQL/PostgreSQL return the JSON array text) work without
  a separate binary format.
