# API Reference

> Applies to **v6.12.0**.

## Database

```js
const { Database } = require('jsql-neo');

// Memory mode
const mem = new Database(':memory:');

// Disk mode (directory storage, flushed automatically on stop())
const disk = new Database('./data/app', { mode: 'disk' });

// Hybrid mode (LRU + asynchronous flush)
const hybrid = new Database('./data', { mode: 'hybrid', flushInterval: 3000 });

// legacy single-file JSON mode (each write appends to .wal, fsync merged by window, save()/close() only do checkpoints)
const legacy = new Database('./data/db.json');

// The examples in the following sections all use this in-memory database
const db = new Database(':memory:');
```

### Constructor options

```ts
interface DatabaseOptions {
  mode?: 'memory' | 'hybrid' | 'disk';              // storage mode, default memory
  autoSave?: boolean;                               // auto-save in legacy file mode, default true
  autoSaveInterval?: number;                        // auto-save interval in legacy file mode (ms), default 0 (save immediately on every write)
  memReserveMB?: number;                            // reserved memory in hybrid mode (MB), default 512
  flushInterval?: number;                           // flush interval in hybrid/disk mode (ms), default 200 for hybrid / 50 for disk
  encryptKey?: string;                              // AES-256-CBC key (16/24/32 bytes)
  versioning?: boolean;                             // row version history, default false
  wal?: boolean;                                    // WAL in legacy file mode, default true; pass false to fall back to legacy semantics
  walCheckpointOps?: number;                        // automatic checkpoint after this many accumulated WAL entries, default 1000, 0 disables
  walSyncInterval?: number;                         // WAL fsync merge window (ms), default 20; 0 = fsync every entry
  isolationLevel?: 'READ_COMMITTED' | 'REPEATABLE_READ'; // default READ_COMMITTED
  slowQueryThreshold?: number;                      // slow query threshold (ms), default 100, <0 disables
  fileLock?: boolean;                               // file lock, default true (enabled in file/directory mode, disabled in memory mode)
}
```

### Initialization / shutdown

The constructor performs initialization; there is no `init()`. All data operations return a Promise.

```js
await db.stop();                    // stop (directory mode flushes automatically; legacy file mode performs one checkpoint)
await db.flush();                   // manual flush (equivalent to save() in legacy file mode)
db.save();                          // legacy file mode: write a snapshot and clear the WAL (checkpoint)
db.backup('./backup.json');         // back up all tables to a JSON file
db.close();                         // save and clean up timers
```

### Persistence and WAL

Single-file mode (`new Database('./data/db.json')`) does not work as "mutate in memory, write to disk only on exit".
Every write immediately appends a JSONL record to `<file>.wal` and `write()`s it to the kernel while processing that change,
covering `insert` / `insertMany` / `update` / `updateById` / `remove` / `removeById` /
`softDelete` / `truncate`, so a `kill -9` of the process does not lose completed writes.
`fsync` is merged by `walSyncInterval` (20ms) windows by default to avoid flushing per entry; passing `0` restores per-entry syncing
(the strictest, roughly 1/10 the throughput of merged mode). Each record is still appended individually; if you need
power-loss safety at an exact moment, call `db.syncWAL()` (fsync the WAL only, no snapshot), which is much lighter than `save()`.
`save()` / `close()` / `stop()` first flush any data still pending within the window.

- **Checkpoints**: `save()` / `close()` / `stop()` / directory-mode `flush()` write the current full dataset as a snapshot,
  then clear the WAL. This only affects recovery speed, not whether data has already reached disk.
- **Automatic checkpointing**: after the WAL accumulates `walCheckpointOps` entries (default 1000), a snapshot runs automatically to prevent
  unbounded log growth; it is skipped while a transaction is in progress. Set to `0` to disable.
- **Replay**: on startup, read the snapshot + replay the WAL in `sequence` order, overwriting idempotently by primary key so rows are not inserted twice;
  a half-written trailing line from a crash is discarded.
- **Exceptions**: `mode: 'hybrid' | 'disk'` (directory storage) and encrypted databases with `encryptKey` set do **not** enable WAL by default
  (the WAL is plaintext); pass `wal: true` explicitly. Passing `wal: false` falls back to the old "in-memory state + `save()` on exit" semantics.
- **Actual behavior of the main path (legacy single-file `new Database(file)`)**: when `autoSaveInterval` is 0 (the default), each write is followed by a synchronous `save()` (writing a full snapshot + immediately `_checkpoint()` to clear and delete the `.wal`), so `.wal` frames only exist momentarily and are not observable after the call returns; `walCheckpointOps` / `walSyncInterval` / `syncWAL()` have no additional effect on this path (durability is guaranteed by the synchronous snapshot). The "per-write WAL frames" described above are observable on the `compat/v1` file-mode path; the main path needs `autoSaveInterval > 0` for frames to accumulate until the timer fires.

```js
const db = new Database('./data/db.json', { walCheckpointOps: 5000 }); // fewer snapshots, longer WAL
const plain = new Database('./data/db.json', { wal: false });         // legacy semantics
```

Restoring data: `db.restore('./backup.json')` loads rows back table by table from the backup; tables missing in the target database are created automatically from the schema persisted in the backup (older backups without a schema infer the structure from the rows), with no need to call `createTable` beforehand; for a full in-memory export/import use `db.export()` / `db.import(data)`.

### Table operations

```js
await db.createTable('posts', { title: { type: 'string' } });   // create table
await db.truncate('posts');                                      // empty the table (not truncateTable)
await db.renameTable('posts', 'articles');                       // rename
await db.dropTable('articles');                                  // drop table

await db.getTables();                 // → string[] (not listTables)
await db.getTableSchema('users');     // → TableSchema
db.stats();                           // → { tables, views, triggers, totalRows, ... }
```

### Data operations

```js
await db.createTable('users', {
  id: { type: 'integer', primaryKey: true },
  name: { type: 'string' },
  age: { type: 'integer' },
});
await db.insertMany('users', [
  { id: 1, name: 'Alice', age: 30 },
  { id: 2, name: 'Bob', age: 17 },
]);

await db.insert('users', { id: 9, name: 'Dave', age: 25 });   // → primary key array
await db.find('users', { age: { $gte: 18 } }, { limit: 10 }); // → Row[]
await db.findById('users', 1);                                // → Row | null
await db.count('users', { age: { $gte: 18 } });               // → number
await db.update('users', { name: 'Dave' }, { age: 26 });
await db.updateById('users', 9, { age: 27 });
await db.removeWhere('users', { name: 'Eve' });
await db.removeById('users', 9);
```

There is no `findOne` on Database; to get a single row use `(await db.find(table, filter))[0]` or `db.findById`.

Vector search:

```js
// v6.12: k-nearest-neighbour lookup over VECTOR(n) columns
const hits = await db.vectorSearch('docs', 'embedding', [1, 0, 0], {
  k: 5,                          // default 10
  metric: 'cosine',              // 'cosine' (default) | 'l2' | 'inner' / 'dot'
  filter: { kind: 'article' },   // optional find() filter
});
// → [{ row, distance }, ...] sorted by ascending distance (lower = closer)
```

See [vector-search.md](vector-search.md) for the `VECTOR(n)` type and distance functions.

### SQL execution

```js
const { Database, executeSQL } = require('jsql-neo');
const db = new Database(':memory:');

await executeSQL(db, "CREATE TABLE users (id INT PRIMARY KEY AUTO_INCREMENT, name TEXT)");
await executeSQL(db, "INSERT INTO users (name) VALUES ('Alice')");

// Result envelope: { ok, rows, columns, affectedRows, rowCount, message, durationMs, ... }
const { rows, columns } = await executeSQL(db, "SELECT * FROM users WHERE id = ?", [1]);

// Shortcut on a Database instance (equivalent to executeSQL(db, ...))
const r = await db.query("SELECT name FROM users");
```

> `executeSQL` rejects SQL comments (`--`, `#`, `/* */`) by default; pass `{ safety: false }` or `{ allowComments: true }` when needed.
>
> Since v6.5.16, safe mode defaults to **single statement**: if the number of statements in one call exceeds `maxStatements` (default `1`), it is rejected; to execute multiple statements at once, explicitly pass `{ maxStatements: <n> }`, or equivalently `{ allowStacked: true }`. It also rejects `DROP TABLE` / `DROP INDEX`, as well as `TRUNCATE` / `DELETE` / `UPDATE` without a WHERE clause (including `WITH ... DELETE`). When writes are needed, explicitly pass `{ allowWrites: true }` (which only allows explicit index DDL such as `DROP INDEX` and ordinary write DDL; full-table `UPDATE`/`DELETE` without WHERE, `TRUNCATE`, and `DROP TABLE` are still blocked by the destructive guard; the server protocol layer allows writes by default), or `{ safety: false }` to disable all safety checks.

### Chained queries (Query)

`Query` takes a **Table instance** (`db._tables[name]`), not a table name:

```js
const { Query } = require('jsql-neo');

const q = new Query(db._tables.users)
  .select(['id', 'name'])
  .where({ age: { $gte: 18 } })
  .orderBy('name')
  .limit(10)
  .offset(0);

q.get();      // → Row[] (executes)
q.first();    // → Row | null
q.count();    // → number
q.exists();   // → boolean
q.toSQL();    // → SQL string (for debugging)
```

The exported class is `Query`; there is no `QueryBuilder`. `db.query()` executes SQL and does not return a query builder.

### Aggregation

Use SQL `GROUP BY` / aggregate functions:

```js
await db.createTable('employees', { dept: { type: 'string' }, salary: { type: 'integer' } });
await db.insertMany('employees', [
  { dept: 'eng', salary: 5000 },
  { dept: 'eng', salary: 4000 },
  { dept: 'ops', salary: 6000 },
]);

const { rows } = await db.query(`
  SELECT dept, COUNT(*) AS headcount, SUM(salary) AS total
  FROM employees
  GROUP BY dept
  HAVING COUNT(*) > 1
  ORDER BY total DESC
  LIMIT 5
`);
```

There is no `aggregate()` method on Database.

### Transactions

```js
await db.begin();
try {
  await db.insert('accounts', { id: 1, balance: 1000 });
  await db.update('accounts', { id: 1 }, { balance: 900 });
  await db.commit();
} catch (e) {
  await db.rollback();
}
```

The method names are `begin` / `commit` / `rollback` (there is no `beginTransaction`). Savepoints:

```js
await db.begin();
await db.savepoint('sp1');
await db.rollbackTo('sp1');
await db.releaseSavepoint('sp1');
await db.listSavepoints();   // → string[]
await db.commit();
```

### Indexes

Indexes are created through SQL (there is no `createIndex` / `dropIndex` / `listIndexes` on Database):

```js
await db.createTable('orders', { user_id: { type: 'integer' }, email: { type: 'string' }, created_at: { type: 'string' } });

await db.query("CREATE UNIQUE INDEX idx_email ON orders(email)");
await db.query("CREATE INDEX idx_composite ON orders(user_id, created_at)");
await db.query("DROP INDEX idx_email ON orders", { allowWrites: true });
```

### Views, triggers, attached databases

```js
// Views (virtual tables backed by a Query-building function)
db.createView('adults', (db) => db.users.where({ age: { $gte: 18 } }).select(['name', 'age']));
await db.adults.get();               // rows
db.getViews();                       // → string[]
db.dropView('adults');

// Triggers
db.createTrigger('log_insert', { event: 'insert', table: 'users', timing: 'after' }, (row) => { /* ... */ });
db.getTriggers();                    // → [{ name, timing, event, table }]
db.dropTrigger('log_insert');

// Attached databases (cross-database access)
db.attach('other', otherDb);
db.getAttached();                    // → string[]
db.detach('other');
```

### CSV import / export

```js
await db.importCSV('users.csv', 'users', { delimiter: ',', hasHeader: true, skipRows: 0, mapping: { csvCol: 'schemaCol' }, strict: false });
const count = db.exportCSV('users.csv', 'users', { age: { $gte: 18 } }, { delimiter: ',', fields: ['id', 'name'] });
// → number of data rows written
```

### Storage conversion

```js
db.convertToColumnar('users');       // build the columnar read cache for a table
db.convertToRow('users');            // drop the columnar cache and go back to row storage
```

### Change streams and version history

```js
const unsubscribe = db.onChange((event) => {
  // event: { type, table, data, timestamp }
});
unsubscribe();                       // stop listening

const stream = db.createChangeStream(); // async iterator over change events
const versions = db.getVersions('users'); // row version history (requires versioning enabled)
```

### Diagnostics

```js
db.getWALInfo();                     // → { enabled, path, pendingOps, flushedCount, replaySummary, lastError }
db.getRecoveryReport();               // → { ...recovery report } | null
```

## Table

```js
const table = db._tables.users;      // Table instance
await table.count();                 // → number
await table.findOne({ name: 'Alice' });
await table.findById(1);
await table.describe();              // → table schema
table.toJSON();                      // → Row[]
await table.createIndex('email');    // field-level index
await table.dropIndex('email');
```

## Plugins and XQL

```js
await db.use('xql');                     // enable the built-in XQL plugin (v6.5.12+)
await db.xqlIndex('users', 'id');        // hash / range index
await db.xqlRefresh('users');
const rows = await db.xql('FROM users |> WHERE id == 1 |> LIMIT 10');
await db.xqlClear();
```

Other APIs: `xqlLoad()` / `xqlTables()` / `xqlCollection()` / `xqlIndex()` / `xqlRefresh()` / `xqlClear()`. Writes automatically invalidate the indexes, which are rebuilt on the next query. Plugins can also be installed from the registry via `jsql plugin install <name>`.

## Compatibility layer (jsql 1.0.0)

```js
const compat = require('jsql-neo/compat/v1');
const db = new compat.Database('./data/app');   // wraps Database
```

`V1Database` makes `createTable` / `dropTable` synchronous and mirrors `db.<table>` accessors; `import` can infer the schema from rows and restore auto-increment primary keys, and `export` returns a deep copy. v6's `Table` / `Query` are already synchronous with signatures consistent with 1.0.0, so the compatibility layer only adds table creation/dropping and table accessors.

See the full API documentation in [README.md](../README.md).
