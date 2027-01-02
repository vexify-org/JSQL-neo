# Quick Start

> Applies to **v6.12.0**.

## Installation

```bash
npm install jsql-neo
npx jsql-neo --version   # 6.12.0 (bare version number, identical to `jsql version` output)
```

## Three Lines of Code

```js
const { Database, executeSQL } = require('jsql-neo');

(async () => {
  const db = new Database(':memory:');
  await executeSQL(db, "CREATE TABLE users (id INT PRIMARY KEY AUTO_INCREMENT, name TEXT)");
  await executeSQL(db, "INSERT INTO users (name) VALUES ('Alice')");
  const { rows } = await executeSQL(db, "SELECT * FROM users");
  console.log(rows); // [[1, 'Alice']]
  db.stop();
})();
```

> CJS has no top-level `await`, so wrap it in an `async` IIFE; in ESM you can use `await` directly.

## Memory Mode vs. Disk Mode

| Mode | Usage | Use cases |
|---|---|---|
| Memory | `new Database(':memory:')` | Tests, caching |
| Disk | `new Database('./data/app', { mode: 'disk' })` | Production persistence |
| Hybrid | `new Database('./data', { mode: 'hybrid', flushInterval: 3000 })` | Balance between performance and persistence |

In single-file mode, `new Database('./data/db.json')` **persists every write step by default**: when a change occurs it immediately appends a record to
`db.json.wal` and `write()`s it to the kernel, so `kill -9` does not lose committed data; `fsync` is coalesced
in windows of `walSyncInterval` (default 20ms), and setting it to `0` disables coalescing to sync each record; `save()` / `close()` only perform
checkpoints (write a snapshot + clear the WAL). For details, see [API Reference · Persistence and WAL](api-reference.md#persistence-and-wal).

## Web UI

```bash
npx jsql-neo ui --port 8080
```

Then open http://localhost:8080

> When listening only on loopback, same-origin browser pages can query directly; to expose it externally add `--auth-token <token>`, and the API will require Bearer authentication. The token can also be supplied via the `JSQL_AUTH_TOKEN` environment variable when `--auth-token` is omitted.

## Multi-Protocol Server

One port serving MySQL / PostgreSQL / MongoDB / Redis clients at the same time:

```bash
npx jsql-neo serve --port 3306 --no-auth
# MySQL client: mysql -h 127.0.0.1 -P 3306
# PostgreSQL client: psql -h 127.0.0.1 -p 3306
# MongoDB client: mongosh mongodb://127.0.0.1:3306
# Redis client: redis-cli -p 3306
```

> `--no-auth` is for local development only; by default the server rejects all client connections, so configure authentication before exposing it in production.

## Browser / WASM Mode

```js
import { JSQL } from 'jsql-neo/wasm/browser.mjs';

const db = new JSQL();
await db.start();

await db.createTable('users', {
  id: { type: 'integer', primaryKey: true },
  name: { type: 'string' },
});
await db.insert('users', { name: 'Alice' });
console.log(await db.find('users', {})); // [{ id: 1, name: 'Alice', … }]

db.stop();
```

> In the browser, `start()` automatically loads `browser_bg.wasm` from the same directory; the WASM engine provides
> methods such as `createTable` / `insert` / `find` / `findById` / `count` / `updateById`
> (there is no `executeSQL`).

## Going Further

- For detailed usage, see the [API Reference](api-reference.md)
- For CLI commands, see [CLI Commands](cli.md)
- For SQL syntax, see the [SQL Reference](sql-reference.md)
