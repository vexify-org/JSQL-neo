# JSQL Plugin & Module System

JSQL Neo supports a unified plugin system across all three engines: **Native** (`NativeJSQL`), **WASM** (`JSQL`), and **Pure JS** (`Database`).

## Quick start

```js
const { JSQL, NativeJSQL, Database, Plugin, ModuleManager } = require('jsql-neo');

// register a plugin manually
const db = new NativeJSQL();
db.use(myPlugin);

// or automatically apply enabled modules (on by default; disable with opts.modules: false)
const db2 = new NativeJSQL({ modules: true });
```

## Plugin format

A plugin can be a **function** or an **object**:

```js
db.use({
  name: 'my-plugin',
  install(db, ctx) {          // ctx = plugin context (see below)
    db.myFlag = true;
  },
  hooks: {
    beforeInsert(table, data) { /* modify data */ return data; },
    afterInsert(table, data, ids) {},
    beforeUpdate(table, id, data) { return true; },   // false = abort
    afterUpdate(table, id, data, result) {},
    beforeDelete(table, id) { return true; },
    afterDelete(table, id, result) {},
    beforeFind(table, query) { return true; },
    afterFind(table, query, result) {}
  },
  onEvent(event, payload) {
    console.log(event, payload);
  }
});
```

## Hooks reference (18 in total, unified)

| Hook | Arguments | Return value | Supported engines |
|------|-----------|--------------|-------------------|
| `beforeInsert` | `(table, data[])` | modified data (written back) / `false` to abort | N/W/D |
| `afterInsert` | `(table, data[], ids)` | — | N/W/D |
| `beforeUpdate` | `(table, id, data)` | modified data (written back) / `false` to abort | N/W/D |
| `afterUpdate` | `(table, id, data, result)` | — | N/W/D |
| `beforeDelete` | `(table, id)` | `true`/`false` | N/W/D |
| `afterDelete` | `(table, id, result)` | — | N/W/D |
| `beforeFind` | `(table, query)` | `true`/`false` | N/W/D |
| `afterFind` | `(table, query, result)` | — | N/W/D |
| `beforeCreateTable` | `(name, schema)` | `true`/`false` | N/W/D |
| `afterCreateTable` | `(name, schema)` | — | N/W/D |
| `beforeDropTable` | `(name)` | `true`/`false` | N/W/D |
| `afterDropTable` | `(name)` | — | N/W/D |
| `beforeFlush` | `()` | `true`/`false` | N/W/D |
| `afterFlush` | `()` | — | N/W/D |
| `beforeCount` | `(table)` | `true`/`false` | N/W/D |
| `afterCount` | `(table, count)` | — | N/W/D |
| `onStart` | `()` | — | N/W/D |
| `onStop` | `()` | — | N/W/D |

N = Native, W = WASM, D = Pure JS Database

## Events

| Event | Payload |
|-------|---------|
| `insert` | `{ table, count, ids }` |
| `update` | `{ table, id, data }` / `{ table, entries }` |
| `delete` | `{ table, ids }` |
| `createTable` | `{ name, schema }` |
| `dropTable` | `{ name }` |
| `start` / `stop` | `{}` |

## Plugin context ctx

The second argument of `install(db, ctx)`:

```js
{
  name,               // plugin name
  engine,             // engine instance
  plugin,             // the plugin itself
  on(hook, fn),       // register a hook
  onEvent(fn),        // register an event listener
  emit(ev, data),     // emit an event
  tables(),           // list of created table names
  hasTable(name),     // whether the table exists
  getTableSchema(name), // table schema
  table(name)         // [Pure JS] table instance
}
```

## Unified engine API

All four engines (Native/WASM/Pure JS) now share the same set of methods:

```js
await db.start();
await db.createTable('users', { name: { type: 'string' }, age: { type: 'integer' } });
const ids = await db.insert('users', [{ name: 'Alice', age: 30 }]);
await db.flush();
const row = await db.findById('users', ids[0]);
const rows = await db.findByIds('users', ids);
const list = await db.find('users', { age: { $gte: 18 } }, { limit: 10 });
const n = await db.count('users');
await db.updateById('users', ids[0], { age: 31 });
await db.updateByIds('users', [[ids[0], { age: 32 }]]);
await db.removeById('users', ids[0]);
await db.removeByIds('users', ids);
await db.stop();
```

## xql plugin

Query JSQL tables with XQL (eXtend Query Language): SQL wired directly onto JS documents,
with equality hash indexes and range indexes, no slower than hand-written JS loops, and
pipe-style syntax.

```js
db.use(require('jsql-neo/lib/plugins').xql());

const rows = await db.xql('SELECT name FROM users WHERE age > 18 ORDER BY name');
const pipe = await db.xql('FROM users |> WHERE age > 18 |> SELECT name |> ORDER BY name');

db.xqlIndex('users', 'id');             // equality → hash index, O(1)
db.xqlIndex('users', 'score', 'range'); // range → range index
```

After a write (INSERT / UPDATE / DELETE) the cache is invalidated automatically and rebuilt
on the next query; XQL is read-only and never writes back, and the JSQL engine remains the
single source of truth for data.

Options:

| Option | Default | Description |
|--------|---------|-------------|
| `indexes` | `{}` | Automatically created indexes: `{ users: ['id', ['score', 'range']] }` |
| `pageSize` | `1000` | Page size when reading tables (`find` has a default limit) |
| `autoLoad` | `true` | Auto-load the source table on the first query |

API (`db.plugin('xql')` returns the same set):

| API | Description |
|-----|-------------|
| `db.xql(sql, { table })` | Run an XQL query (auto-loads the source table; `opts.table` picks the data source) |
| `db.xqlLoad(table)` | Explicitly load a table as an XQL collection |
| `db.xqlRefresh(table)` | Force a rebuild of a table |
| `db.xqlIndex(table, field, type)` | Create an index at runtime (`type` defaults to a guess from the field type) |
| `db.xqlTables()` | List of loaded collection names |
| `db.xqlCollection(table)` | Get the XQL collection (`null` if not loaded) |
| `db.xqlClear(table?)` | Clear the cache (clears all when no argument is given) |

> The XQL source is vendored in `lib/xql/` (vendored from `vexify-org/XQL` v0.3.0), so
> `db.use('xql')` needs no extra dependency installed.

## Module system (CLI + code)

### CLI

```
jsql mod add --address /path/mod.js     # register a module (-a shorthand)
jsql mod enable <name>                   # enable (enables dependencies automatically)
jsql mod disable <name>                  # disable (cascades to modules depending on it)
jsql mod remove <name>                   # remove registration
jsql mod list | ls [--json]              # list
```

Config is persisted at `~/.config/jsql/mod.config` (override with the `JSQL_MOD_CONFIG`
environment variable).

### Module file format

```js
jsql.mod.nameset('timestamp');           // module name (default = filename without extension)
jsql.mod.priority(1);                    // install order (small → large, default 0)
jsql.mod.depends('base');                // dependencies: auto-enabled on enable, cascade-disabled on disable
jsql.mod.api({ version: '1.0' });        // expose API to other modules (manager.api(name))
jsql.mod.on('beforeInsert', (t, d) => d);
jsql.mod.onEvent((ev, p) => {});
jsql.mod.install((db, ctx) => {});       // or module.exports = plugin object
```

### Code API

```js
const { ModuleManager } = require('jsql-neo');
const mgr = new ModuleManager();

mgr.add('/path/mod.js');        // register
mgr.enable('name');             // enable (including dependencies)
mgr.disable('name');            // disable (cascading)
mgr.enableAll();  mgr.disableAll();
mgr.applyTo(db);                // apply all enabled modules to an instance
mgr.get('name');                // load the plugin object
mgr.api('name');                // get the API exposed by the module
mgr.list();                     // list
```

**Auto-apply**: `new NativeJSQL()` / `new JSQL()` automatically applies enabled modules to
the instance at construction time (sorted by priority + depends); `{ modules: false }` turns
it off.

## Plugin helper class

```js
const { Plugin } = require('jsql-neo');

const timestampPlugin = new Plugin('timestamp')
  .on('beforeInsert', (table, data) => {
    data.forEach(r => r.created_at = new Date().toISOString());
    return data;
  })
  .onEvent((ev, payload) => console.log(ev))
  .install((db, ctx) => {})
  .build();

db.use(timestampPlugin);
```

## Notes

- A `before*` hook returning `false` aborts the operation
- `beforeInsert`/`beforeUpdate` may modify data (return the modified value)
- A `throw` inside a hook propagates to the caller; `onEvent` errors are silently ignored
- Circular dependencies raise an error; disabling cascades to prevent orphan modules

## About sandboxing (important)

**Neither plugins nor modules are sandbox-isolated**, so do not load plugins from untrusted
sources:

| Loading method | Actual behaviour |
|---|---|
| `db.use(plugin)` | The plugin object is attached directly to the core with the same privileges as the core |
| `jsql mod add <dir>` | Module files run in a restricted `vm.createContext` sandbox; `require` / `process` / `Buffer` are not injected by default — set `JSQL_ALLOW_UNSAFE_MODULES=1` to allow them |

In other words, plugin code (`db.use`) can access all Node APIs such as `fs` and
`child_process`, and can modify internal core state. Module files (`jsql mod add`) run in a
restricted sandbox by default and **do not get `require`**; `require` / `process` / `Buffer`
are only injected when `JSQL_ALLOW_UNSAFE_MODULES=1` is set, at which point modules have the
same privileges as the host and are **not isolated**.

> The sandbox only constrains the globals visible to module scripts (`vm.createContext` +
> injection allowlist at `lib/mod.js:292-305`); it is not a security boundary: with
> `JSQL_ALLOW_UNSAFE_MODULES=1` it has the same privileges as plain `require`. Plugin objects
> (`db.use`) always have core privileges — if you need strong isolation, solve it at the
> process level (containers / child processes / restricted runtime users and permissions).
