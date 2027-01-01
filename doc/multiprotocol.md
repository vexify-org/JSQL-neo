# Multiprotocol Server

> Corresponding version **v6.12.0**.

> One TCP port serves MySQL / PostgreSQL / MongoDB / Redis clients simultaneously, operating on the same data.

## Quick start

```js
const { createMultiServer } = require('jsql-neo');

const srv = createMultiServer({
  port: 3306,        // listening port
  host: '0.0.0.0',   // externally bound address
  dataDir: './data', // data directory (in-memory only if omitted)
  noAuth: true,      // disable authentication (defaults to false)
  auth: { root: { password: 'secret', databases: ['*'] } }, // user table (optional)
  idleProtocol: 'mysql', // which protocol to use when no bytes arrive within 200ms
  sniffTimeout: 200,
});

srv.listen(() => console.log('multiprotocol on', srv.address.port));
// ... later, srv.close() to shut down gracefully
```

Equivalent command line:

```bash
jsql serve -p 3306 --data-dir ./data --no-auth
```

`jsql serve` is in multiprotocol mode by default; add `--mysql-only` to fall back to serving MySQL only.

## How protocol sniffing works

After a connection is established, the server collects the first packet's bytes and decides according to the table below:

| First byte / pattern | Protocol | Description |
|---|---|---|
| `0x00` (big-endian Int32 length, < 2^24) | PostgreSQL | PG's StartupMessage length header |
| `0x0a` / `0x0d` | MySQL | client handshake protocol version byte |
| Int32LE length + opCode `2004/2012/2013` | MongoDB | OP_QUERY / OP_COMPRESSED / OP_MSG |
| ASCII command / RESP prefix (`* + $ - :`) | Redis | plain command or RESP array |
| No bytes within 200ms | `idleProtocol` (MySQL by default) | MySQL clients wait for the server's handshake packet; idle Redis connections also send no bytes, adjustable via `idleProtocol` |

The implementation is `sniffProtocol(buf)` in `lib/multiserver.js`; it decides based on the first 16 bytes, with an extremely low misdetection rate:

- The first byte of a Redis command is always printable ASCII, whereas the first byte of a Mongo message length is almost always a binary byte
- PG's first byte is `0x00`, which can never be confused with MySQL's `0x0a/0x0d`
- MySQL clients that do not proactively send bytes (waiting for the handshake) are covered by `sniffTimeout`
- MongoDB's OP_MSG supports both kind 0 (command body) and kind 1 (document sequence,
  which is the path taken by `insertMany`)

## Shared data model

The four SQL / document protocols share the same `Database` engine instance (lazily created by database name):

- MySQL / PG tables ↔ Mongo collections (a row is a document, `_id` corresponds to the primary key or matches the whole row)
- A table created via MySQL can be accessed directly by Mongo clients by collection name
- Redis uses an independent key namespace (e.g. `app:users:count`) and does not conflict with tables

```text
// Internal structure of the multiprotocol server (pseudocode)
getEngine('app')  // → Database('./data/app')
  ├── mysql handler   ── reads the same engine
  ├── pg handler      ── reads the same engine
  ├── mongo handler   ── reads the same engine
  └── redis handler   ── separate key storage
```

## Port and process management

```js
srv.listen();                  // start listening (idempotent)
srv.address                    // → { address, port } actual address (getter)
srv.close()                    // close all connections, flush all engines to disk, release the port
```

- Each engine runs `engine.stop()` on `close()` (flush to disk + cleanup)
- Automatic cleanup on disconnect (the `_sockets` collection)
- If the port is already in use, notification comes through the `onError` callback; throws by default
