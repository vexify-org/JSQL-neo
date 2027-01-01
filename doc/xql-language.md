# XQL Language Reference

> Applies to version **v6.12.0**.

XQL (eXtend Query Language) is a small in-process query tool vendored with the JSQL-neo repository (`lib/xql`), used to query in-memory "arrays of objects" directly. It is not a dialect of the SQL engine that ships with JSQL-neo, and its syntax and semantics are not compatible with it; it has no persistence, transactions, network protocol, or write operations.

## Entry API

```js
const { xql, Collection } = require('jsql-neo/lib/xql');
```

| Call form | Description |
| --- | --- |
| `xql(sql)` | Fetch data from the global registry by the collection name in `FROM` |
| `xql(sql, tables)` | `tables` is `{ collectionName: rowsArray }` |
| `xql(sql, rows)` | The `rows` array is used directly as the data source; the collection name is just a placeholder |
| `xql(sql, collection)` | Pass a `Collection` instance |
| `xql(sql, scope?, opts?)` | The third argument supports `{ copy: true }` |

```js
const rows = [{ name: 'alice', age: 30 }, { name: 'bob', age: 20 }];
xql('SELECT name FROM users WHERE age > 20', { users: rows });
xql('SELECT name FROM users WHERE age > 20', rows);      // pass the array directly
xql('FROM users', { users: rows }, { copy: true });      // shallow-copy each result row
xql('FROM users', { users: rows, copy: true });          // copy can also go in the second argument
```

`opts.copy` only takes effect for results **without a projection** (`SELECT *` or only `FROM`); in that case internal row references are returned by default, and `copy: true` makes a `{ ...row }` shallow copy of each row. With a projection, a new object is generated every time.

`Collection` and global helper methods:

| Member | Description |
| --- | --- |
| `new Collection(name, rows)` | Create a collection; if `rows` is not an array it is treated as an empty array |
| `.query(sql, opts?)` | Uses itself as the data source; the collection name in `FROM` must equal `name`, otherwise it throws |
| `.index(field, type?)` | Create an index; `type` is `'hash'` or `'range'`, and when omitted it guesses from the first row's field type (numbers use range, everything else hash) |
| `.indexFields()` / `.dropIndexes()` / `.reindex()` | Inspect, delete, and rebuild indexes |
| `.insert(...docs)` / `.clear()` / `.size` | Append rows, clear, row count |

`xql.load(name, rows)`, `xql.collection(name)`, and `xql.index(nameOrColl, field, type)` are used for global registration, lookup, and index creation respectively. There are also `xql.parse`, `xql.compile`, `xql.clearCache()`, `xql.cacheSize()`, `xql.fromJSQL(db, table, opts)` (a read-only adapter), and `xql.version` (internal version number `0.3.1`).

The compile cache is keyed by query text (limit 500 entries, cleared entirely when full); the cache key also includes whether an index is used, the identity of the index `Map`, and the `copy` flag, so reloading a same-named collection or rebuilding an index will not mistakenly reuse a stale compiled closure.

## Lexical structure

| Category | Rule |
| --- | --- |
| Identifier | First character `[A-Za-z_$@]`, subsequent `[A-Za-z0-9_$@]`; case-sensitive, fields are read by exact property lookup |
| Quoted identifier | Backticks: `` `order` ``, can contain keywords or special characters |
| Keyword | Case-insensitive (`select` is equivalent to `SELECT`) |
| String | Single or double quotes; supports `\n \t \r \0` escapes, any other `\x` is treated as the character `x` |
| Number | Decimal, fractional, leading decimal point, scientific notation (`1e3`); a leading minus sign is supported |
| Other literals | `NULL`, `TRUE`, `FALSE` |
| Comments | `--` or `//` to end of line; block comments are not supported |
| Path/subscript | `a.b.c` accesses nested fields, `a[0]` accesses array elements |

Note: double quotes denote a **string**, not an identifier (`SELECT "name"` returns the constant `"name"`); `?`, `:name`, and `;` are not valid characters and directly raise a lexical error.

## Statement structure

Two forms are supported, and they parse into the same AST:

```sql
SELECT name, age FROM users WHERE age > 18 ORDER BY name LIMIT 10

FROM users |> WHERE age > 18 |> SELECT name |> ORDER BY name |> LIMIT 10
```

In pipe form, `|>` may be omitted for the first `WHERE`, but every subsequent stage must start with `|>`. Repeated `WHERE` clauses are chained with `AND`; `SELECT`, `ORDER BY`, and `LIMIT` may each appear only once (duplicates throw).

| Clause | Behavior |
| --- | --- |
| `SELECT expr [AS alias], ...` | An alias can be written as `AS ident`, or `AS` can be omitted and an identifier follows directly; `SELECT *` returns the whole row |
| `FROM collection` | Only one data source is allowed; table aliases are not supported |
| `WHERE expression` | See the boolean rules in the next section |
| `ORDER BY expr [ASC|DESC], ...` | Multiple sort keys, default `ASC`; sorts by expression and does not resolve SELECT aliases |
| `LIMIT n` | Accepts only a numeric literal |
| `OFFSET n` / `SKIP n` | Accepts only a numeric literal; can be used on its own |

The execution order of the pipe stages is fixed: **WHERE → ORDER BY → SELECT → LIMIT/OFFSET**, regardless of the order in which they are written. For example, `FROM t |> LIMIT 1 |> WHERE v = 7` still filters before truncating.

The clause order of the classic form is also fixed: `SELECT → FROM → WHERE → ORDER BY → LIMIT → OFFSET/SKIP`; putting `SKIP` before `LIMIT` raises an error for "extra content".

`SELECT *` cannot be mixed with other columns or aggregates: once `*` appears, the remaining projection items are silently ignored and the raw row is returned directly.

## Expressions and operators

Precedence from low to high: `OR` < `AND` < `NOT` < comparison < `+ -` < `* / %` < unary minus < path/subscript. Parentheses can be used for explicit grouping.

| Operator | Description |
| --- | --- |
| `=`, `==` | Strict equality `===`, no type conversion; if either operand is `null`/`undefined` → `NULL` |
| `!=`, `<>` | Strict inequality `!==`; `null` → `NULL` |
| `<`, `>`, `<=`, `>=` | JS relational comparison; presence of `null` → `NULL` |
| `AND`, `OR` | Logical and/or, result converted to boolean |
| `NOT` | Three-valued logic: `true→false`, `false→true`, `NULL→NULL` (treated as false in WHERE) |
| `+ - * / %` | Arithmetic; either operand `null` → `NULL`; when the divisor is 0, `/` and `%` return `NULL` |
| `IN (v1, v2, ...)` | Strict equality matching; left side `null` → `NULL` |
| `NOT IN (...)` | Negation of `IN`; if the list contains `NULL` the result is `UNKNOWN` (treated as false) |
| `BETWEEN a AND b` | Closed interval; either operand `null` → `NULL` |
| `LIKE 'pat'` | Case-insensitive regex matching, `%` matches any sequence, `_` matches a single character; non-string value → `NULL` |
| `IS NULL` / `IS NOT NULL` | Checks both `null` and `undefined` (missing fields) |
| `-expr` | Unary minus; `null` → `NULL` |

Type and boolean rules:

- Equality comparisons are strict, so `1 = '1'` is false; relational comparisons with mixed types follow JS implicit conversion.
- `WHERE` only treats **boolean `true`** as passing; truthy values such as the number `1` do not pass.
- For `LIKE`, only `%` and `_` are wildcards, and all other regex metacharacters are escaped; the pattern can also be an expression.
- There is no `IS TRUE`, no `IS DISTINCT FROM`, and no `||` string concatenation (use `CONCAT`).

## Built-in functions

Function names are case-insensitive, and unknown names throw. Except for `COALESCE`, the result is `NULL` if any argument is `null`.

| Function | Description |
| --- | --- |
| `UPPER(x)` / `LOWER(x)` | Convert to uppercase / lowercase |
| `LENGTH(x)` | String length |
| `TRIM(x)` | Strip leading and trailing whitespace |
| `ABS(x)` / `FLOOR(x)` / `CEIL(x)` / `SQRT(x)` | Math functions |
| `ROUND(x[, digits])` | Rounding; `digits` defaults to 0 |
| `COALESCE(a, b, ...)` | Return the first non-`null` value, or `null` if all are `null` |
| `CONCAT(a, b, ...)` | Stringify and concatenate in order |
| `SUBSTR(s, start[, len])` | 1-based indexing; `SUBSTRING` is an alias |

## Aggregates

`COUNT`, `SUM`, `AVG`, `MIN`, and `MAX` are supported, but **only in the SELECT projection**; using them anywhere else, such as in `WHERE`, throws.

```js
xql('SELECT COUNT(*) AS c, SUM(age) AS total, AVG(age) AS avg FROM t', { t });
```

| Aggregate | Behavior |
| --- | --- |
| `COUNT(*)` | Count rows; `0` for an empty collection |
| `COUNT(expr)` | Count non-`null` values |
| `SUM(expr)` | Ignores `null`; `null` when there are no valid values |
| `AVG(expr)` | Ignores `null`; `null` when there are no valid values |
| `MIN(expr)` / `MAX(expr)` | Ignores `null`; `null` when there are no valid values |

There is no `GROUP BY`; aggregates always apply to the **entire result set** after `WHERE` filtering. If the projection consists entirely of aggregates, a single row is returned; once ordinary columns are mixed in (such as `SELECT name, COUNT(*)`), there is no grouping — instead one record is output for each row, with the aggregate value being the global value over that result set — which differs from standard SQL.

## Indexes and caching

Indexes only narrow down candidate rows; the final decision is still made by evaluating the full predicate, so results are the same with or without an index, and the output preserves the original row order. Only top-level `AND` conjuncts of the form `field operator literal` can hit an index; hash indexes are suited to equality, range indexes to equality and range comparisons, and when there are too many candidates it falls back to a full table scan. `Collection` rebuilds indexes automatically after `insert` or a change in row count; after modifying field values in place directly you need to call `reindex()` manually.

## Error behavior

| Scenario | Result |
| --- | --- |
| First argument is not a string | Throws |
| Query is empty or whitespace only | Throws |
| Unterminated string / backtick | Throws, with position |
| Invalid number (such as `1.2.3`) | Throws, with position |
| Unrecognized character (`;`, `?`, `:`, etc.) | Throws, with position |
| Syntax error, trailing content after the statement | Throws, with position and the current token |
| Duplicate `SELECT` / `ORDER BY` / `LIMIT` in a pipe | Throws |
| Unknown function | Throws at compile time |
| Aggregate outside the SELECT projection | Throws |
| Collection not loaded, or not present in the scope | Throws |
| `Collection.query` whose `FROM` does not match the collection name | Throws |

Unknown fields do **not** raise an error: path evaluation yields `undefined`, which is treated as false in `WHERE` and produces a key with value `undefined` in the projection. Since parameter placeholders are not supported, errors such as "duplicate parameters" do not exist either.

## Differences from SQL / limitations

| Not supported | Description |
| --- | --- |
| `GROUP BY` / `HAVING` | Although the lexer has corresponding keywords, the parser does not accept them |
| `DISTINCT` | Same as above; `SELECT DISTINCT` raises a parse error |
| `JOIN` / subqueries / `UNION` | None are supported; `FROM` can only be a single collection |
| Write operations and DDL | `INSERT`, `UPDATE`, `DELETE`, `CREATE`, etc. are all unsupported |
| Parameter placeholders | `?` and `:name` are not supported |
| Multiple statements / semicolons | Not supported; even a trailing semicolon errors |
| Other SQL constructs | `CASE`, `CAST`, `EXISTS`, window functions, `FROM` aliases, etc. are not implemented |

Other semantic differences: double quotes are strings rather than identifiers; identifiers are case-sensitive; `LIKE` is case-insensitive by default; in `ORDER BY`, `NULL` sorts first in ascending order and last in descending order, numbers/booleans compare numerically, and other values compare as strings; mixing aggregates with ordinary columns does not group; pipe stages execute in a fixed order; `LIMIT`/`OFFSET` do not error on negative numbers and follow `Array#slice` behavior.
