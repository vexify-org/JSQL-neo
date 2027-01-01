# audit16 · Client matrix SQL DML silently dropped (WASM / Native)

**Severity: P1 (silent data error)** · baseline `05791b8` · by iwp6481, vexify

## Symptom (raw output on 05791b8)

After creating a table with an object shorthand schema, modify data through the SQL layer:

```js
const { JSQL } = require('./lib/wasm_client');
const db = new JSQL({ modules: false }); await db.start();
await db.createTable('t', { id: 'integer primary key auto_increment', v: 'integer', email: 'string unique' });
await db.insert('t', [{ v: 10, email: 'a' }, { v: 20, email: 'b' }]);

await db.query('UPDATE t SET v=99 WHERE id=1');   // → affectedRows: 1
await db.query('DELETE FROM t WHERE id=2');       // → affectedRows: 1
```

```
update affected 1 rows [{"id":1,"v":10,...},{"id":2,"v":20,...}]   // not modified
delete affected 1 rows [{"id":1,"v":10,...},{"id":2,"v":20,...}]   // not deleted
dup unique insert: accepted                                        // unique constraint broken
```

The Native client (`lib/native_client`) produces the same shape and output; both WASM and
Native silently drop the write. The `affectedRows` of `UPDATE`/`DELETE` is 1 in both cases,
so the caller gets no failure signal at all.

## Root cause

In both clients, `createTable()` only normalizes the schema when it is a **string**:

```js
this._schemas[name] = typeof schema === 'string' ? mapNativeSchema(schema) : schema;
```

When an object such as `{ id: 'integer primary key auto_increment' }` is passed, it is
stored as-is, so the column definitions are still strings. The UPDATE / DELETE branch of
`lib/sql.js` uses

```js
const pkCols = Object.keys(schema).filter(k => schema[k].primaryKey);
```

to find the primary-key columns — `schema['id']` is a string, `.primaryKey` is undefined,
`pkCols` is empty, and the **whole row object** is then used as the id:

```js
const id = pkCols.length === 0 || pkCols.length > 1 ? targetRow : this._rowPkId(...);
await this.engine.updateById(targetPhys, id, data);   // id = { id:1, v:10, ... }
```

The storage layer treats a non-numeric id as an invalid row number / invalid reference, so
the entire write is discarded while the counter has already been `count++`ed. The same
happens to `schema[col].unique` / `.required` / `.default` and all other flags: they are
unreadable, so the constraint layer (the UNIQUE check in `sql.js`) breaks as well.

## Fix

`lib/wasm_client.js` / `lib/native_client.js` gained `normalizeClientSchema()`;
`createTable()` and `addColumn()` now always normalize the user schema into column
definition objects before storing it in `_schemas` (types keep the JS-side spelling
`integer/string/...`, to avoid disturbing the normalization cache):

- string column definitions → `parseShorthandSchema()` expands
  `primaryKey/autoIncrement/required/unique/default`;
- object column definitions → `type` is lowercased consistently, and
  `primary_key/auto_increment` → `primaryKey/autoIncrement`;
- underscore style, shorthand strings, and mixed object forms are now equivalent.

## After the fix (same script)

```
update affected 1 rows [{"id":1,"v":99,...},{"id":2,"v":20,...}]
delete affected 1 rows [{"id":1,"v":99,...}]
dup unique insert err 1062
dup pk insert err 1062
```

The Native side passes 6/6 as well. Regression test:
`test/audit16-client-schema-dml.test.js` (12 assertions, 6 for WASM + 6 for Native).

## dedup

- No entry of the same name in audit15/DEDUP; audit14 once fixed the `nullable` backfill in
  `addColumn`, but never touched the normalization itself for object schemas stored in
  `_schemas`.
- A-06 (P1, `CONSTRAINT uq_y UNIQUE KEY (y)` skipped by `lib/sql.js`) is a missing
  table-level UNIQUE KEY parse in the **pure JS engine** — a different path from this client
  schema normalization, so it is not a duplicate.

## Impact

- `db.query('UPDATE/DELETE ...')` was previously unusable on the WASM / Native clients
  (silent no-op);
- For any client table created with an object shorthand schema, UNIQUE / NOT NULL / DEFAULT
  may be skipped on the SQL write path;
- The "one entry that differs from node:sqlite" in the Native single-process diff is very
  likely this class of write not landing on disk.
