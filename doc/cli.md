# CLI Commands

> Applies to version **v6.12.0**. Commands are shown as `jsql`; for local development you can use `node bin/jsql`.

## Quick start

```bash
npm install -g jsql-neo
# or run npx jsql-neo <command> directly
```

## Offline mode (default behavior)

**The CLI startup path makes no network requests**; queries, scripts, and `jsql serve` are all handled locally.
Only a few commands that the user explicitly runs access the internet:

| Command | Target | Why network is required | How to disable |
| --- | --- | --- | --- |
| `jsql star` | `auth.vexify.top` + GitHub | OAuth authorization needs a server-side token exchange | `JSQL_OFFLINE=1` |
| `jsql star --token-check` | `api.github.com` | Star status only exists on the GitHub account side | `JSQL_OFFLINE=1` |
| `jsql update` | `registry.npmjs.org` | Whether a newer version exists is only known to the registry | `JSQL_OFFLINE=1` |
| `jsql plugin list\|search\|info\|install` | `registry-beta.vexify.top` | The plugin catalog only lives remotely | `JSQL_OFFLINE=1` |
| `npm install` (postinstall) | GitHub releases | The prebuilt Rust `.node` binary is not in the npm tarball | `JSQL_NO_NATIVE_DOWNLOAD=1` or `JSQL_OFFLINE=1` |

```bash
export JSQL_OFFLINE=1        # 1 / true / yes / on all work
jsql native status           # still works: purely local checks
jsql update                  # prints a readable offline reason, sends no request
```

Loopback traffic to `127.0.0.1` only (communication between `jsql serve` and clients / the Web UI)
does not count as external network access and keeps working in offline mode. Every outbound point has
a `NETWORK:` comment in the source explaining the reason and trigger conditions; see
`lib/network-policy.js` for the convention.

## native — local addon status

```bash
jsql native                  # same as status
jsql native status           # whether tag / version match (exit 0=OK, 1=mismatch or not recorded)
jsql native verify           # recompute the SHA256 of the .node and compare with the install record
jsql native verify --json    # structured output, convenient for CI consumption
jsql native refresh          # re-fetch the verified addon, then report status once
```

| State | Meaning |
| --- | --- |
| `OK` | The current `.node` matches the package version and the install checksum |
| `MISMATCH` | Version tag does not match |
| `CORRUPT` | File contents do not match the SHA256 recorded at install time (`status` cannot detect this) |
| `MISSING` / `UNVERIFIED` / `UNREADABLE` | File missing / no install metadata / cannot be read |

`verify --json` outputs `packageVersion` / `expectedTag` / `installedTag` /
`present` / `size` / `expectedSha256` / `actualSha256` / `state`.

> `status` only looks at the metadata tag; if the file was replaced but the metadata was not
> touched it still reports OK. Use `verify` for that scenario.

## star / update

```bash
jsql star                    # browser OAuth authorization to confirm a star
jsql star --token-check      # query the API directly via GITHUB_TOKEN / gh, without opening a browser
jsql star --reset            # clear the confirmed state
jsql update                  # check for / install a new version
jsql update --check          # check only, do not install
jsql update --dry-run        # print the commands that would run (works offline with JSQL_OFFLINE=1, exit code 0)
```

Whether you have starred is determined solely by the local `~/.jsqlmr` (can be overridden with `JSQL_MR_PATH`).
`JSQL_NO_STAR_NAG=1` silences the startup prompt; the prompt itself makes no network requests.

## serve — single-port multi-protocol server

```bash
jsql serve --port 3306 --data-dir ./data --no-auth
jsql serve --port 3306 --host 127.0.0.1 --data-dir ./data --no-auth --log
jsql serve --port 3306 --mysql-only      # serve only the MySQL protocol (legacy behavior)
```

> By default (without `--no-auth`) the server rejects all client connections; `--no-auth` is for local
> development only. In production, configure authentication before exposing the server externally.

| Option | Description |
| --- | --- |
| `--port`, `-p` | Listening port (default 3306) |
| `--host` | Listen address (default 127.0.0.1) |
| `--data-dir` | Directory for database storage |
| `--no-auth` | Allow unauthenticated connections |
| `--log` | Print executed queries to stdout |
| `--mysql-only` | Start only the MySQL Wire Protocol without protocol sniffing; when PG/Mongo/Redis clients connect by mistake, the server replies with a readable error in the matching protocol (PG `08P01` / Mongo OP_MSG error / Redis `-ERR`) and closes the connection |

```bash
mysql -h 127.0.0.1 -P 3306 -u root
psql "host=127.0.0.1 port=3306 user=postgres dbname=app"
mongosh "mongodb://127.0.0.1:3306/app?directConnection=true"
redis-cli -h 127.0.0.1 -p 3306 PING
```

The protocol is sniffed from the first packet of each connection: OP_MSG/OP_QUERY → MongoDB, `0x00` → PostgreSQL,
`0x0a/0x0d` → MySQL, and everything else is treated as Redis. MySQL clients wait for the server to send a
handshake packet first, so connections with no bytes within 200ms are treated as MySQL by default
(`idleProtocol` can be changed to `redis` / `pg` / `mongo`).

> The four flags `--mysql` / `--pg` / `--redis` / `--mongo` from the old docs were never implemented;
> protocol sniffing now handles everything uniformly. `--password` / `--auto-save` / `--save-interval`
> do not exist either.

### Multi-protocol: Node API

```js
const { createMultiServer } = require('jsql-neo');
const srv = createMultiServer({ port: 3306, host: '0.0.0.0', dataDir: './data', noAuth: true });
srv.listen(() => console.log('listening on', srv.address.port));
```

You can also start a single protocol stack on demand (`createMysqlServer` / `createPgServer` /
`createMongoServer` / `createRedisServer`), each listening on its own port.

## server — background daemon service (start / stop / status)

`jsql server` runs the multi-protocol service (MySQL / PostgreSQL / MongoDB / Redis, with the same
single-port four-protocol sniffing as `serve`) as a detached background child process
(`bin/jsql-server`); it supports checking status and stopping it.

```bash
jsql server start --port 3306 --data-dir ./data --no-auth
jsql server start --port 3828 --no-auth --data-dir ./srvdata
# jsql server started (pid 7580, 127.0.0.1:3828, dataDir: .../srvdata). Log: ~/.jsql/server.log
jsql server status
# jsql server is running (pid 7580).
#   127.0.0.1:3828 listening
jsql server stop
# jsql server stopped (pid 7580).
jsql server status
# jsql server is not running.   (exit code 1)
```

- Status/log files: `~/.jsql/server.pid` (PID + startup token), `~/.jsql/server.json` (startup config), `~/.jsql/server.log` (child process log).
- Options: `--port/-p` (default 3306), `--host` (default 127.0.0.1), `--data-dir/-d` (default in-memory),
  `--auth/-a user:password[:db1,db2]` (repeatable), `--no-auth` (local development only), `--config <json>`.
- Exit codes: `start` / `stop` return 0 on success; `status` returns 0 when running and 1 when not running (convenient for liveness checks in scripts/CI, with semantics like `systemctl status`);
  if the action is missing or misspelled (such as `jsql server`, `jsql server reboot`), usage is printed and it exits with 1.
- The usage shown by `jsql server --help` or in the description is `jsql server <start|stop|status>`.

## ui / tui / redis / bench

```bash
jsql ui --port 8080                         # Web admin UI + HTTP API
jsql tui --data-dir ./data --dialect pg     # interactive SQL terminal (history, Tab, CJK alignment)
jsql redis --port 6379 --data-dir ./data    # standalone Redis protocol server
jsql bench --rows 10000 --iterations 100    # built-in benchmark (--n is an alias of --rows)
```

### ui

| Option | Description |
| --- | --- |
| `--port`, `-p` | HTTP port (default 8080) |
| `--host` | Listen host (default 127.0.0.1) |
| `--data-dir`, `-d` | Directory containing `*.json` databases (default `.`) |
| `--auth-token` | Require this Bearer token for `/api/*` |
| `--readonly` | Never write back to disk |
| `--no-auth` | Allow anonymous access (local development only) |
| `--allow-origin` | CORS `Access-Control-Allow-Origin` echoed on every response |
| `--max-body` | Request body size limit in bytes (default 2 MB) |

> When `jsql ui` listens on a loopback address only, same-origin browser pages can query it directly; with
> `--auth-token <token>`, all `/api/*` requests must carry `Authorization: Bearer <token>`. After receiving a 401,
> the built-in console shows a token input bar (stored only in the local `localStorage`), and subsequent requests
> automatically include the Bearer header. When `--auth-token` is omitted, the token is read from the
> `JSQL_AUTH_TOKEN` environment variable (same Bearer scheme).

### tui

| Option | Description |
| --- | --- |
| `--data-dir, -d` | Data directory (default: in-memory) |
| `--db` | Database name (default: default) |
| `--dialect, -t` | SQL dialect: `mysql` or `pg` (default: `mysql`) |

### bench

| Option | Description |
| --- | --- |
| `--rows` | Number of rows to insert (default 10000); `--n` is a compatible alias of `--rows` |
| `--iterations` | Number of query rounds (default 100) |
| `--data-dir, -d` | Data directory (default :memory:) |
| `--json` | Output as JSON |

## export / import — data migration

```bash
jsql export users backup.json
jsql export orders orders.csv --db ./data/app.json
jsql import dump.sql --db ./data/app.json
jsql import data.json --db ./data/app.json
jsql import data.csv --table users --db ./data/app.json
```

| Option | Description |
|---|---|
| `--db` | Target database file (default `./db.json`) |
| `--table` | Target table for CSV import (required) |
| `--strict` | Abort the import on the first error |
| `--overwrite` | Replace an existing table of the same name before importing instead of reporting `Table already exists` (applies to both JSON and CSV imports) |
| `--json` | Output machine-readable results |

> CSV import requires the target table to exist. If the table does not exist, create it with SQL first, or place
> `<file>.csv.schema.json` (e.g. `{"id":"integer primary key","name":"string"}`) in the same directory as the CSV
> so the table is created automatically during import; the error message points to the corresponding next step.

## plugin — plugin registry

```bash
jsql plugin list                # alias: jsql plugin ls
jsql plugin search <keyword>
jsql plugin install <name>
jsql plugin uninstall <name>    # alias: jsql plugin remove
jsql plugin info <name>
```

`ls` is an alias of `list`; `remove` is an alias of `uninstall`.

Installed plugins (such as `xql`) are loaded automatically when `new Database()` is called, and you can also
use `db.use('xql')` in code. These commands access the remote registry and give a clear reason when offline.

## uninstall — remove user data and/or the global package

```bash
jsql uninstall
jsql uninstall --yes --keep-data
jsql uninstall --global
jsql uninstall --all
jsql uninstall --dry-run
jsql remove --json            # alias of uninstall
```

`jsql uninstall` removes jsql-neo user data (plugins / config / cache) from the local machine; use `--global` to
also uninstall the global npm package, or `--all` to remove both user data and the global package. `jsql remove` is
an alias of `jsql uninstall`.

| Option | Description |
| --- | --- |
| `--yes, -y` | Skip the confirmation prompt |
| `--keep-data` | Keep user data (plugins/config/cache) |
| `--global` | Only uninstall the global npm package |
| `--all` | Remove user data and the global npm package |
| `--dry-run` | Show what would be removed without changing anything |
| `--json` | Output as JSON |

Without `--yes`, a TTY run asks for confirmation; a non-TTY run refuses unless `--dry-run` is given. Exit code 1
is returned if any target fails to remove.

## version

```bash
jsql version
# 6.12.0
```

## Common options

| Option | Description |
|---|---|
| `--port, -p` | Port number (available for `serve` / `ui` / `redis`) |
| `--host` | Listen address (default 127.0.0.1) |
| `--data-dir, -d` | Data directory |
| `--no-auth` | Allow unauthenticated connections (local development only) |
| `--log` | Print executed queries / commands to stdout |
| `--json` | JSON output (export / import / bench / plugin / native verify) |

> The flags `--password` / `--auto-save` / `--save-interval` / `--verbose` from the old
> docs do not exist; for authentication use `--auth` (`redis` / `server`) or `--auth-token` (`ui`).

## Maintainers: release gate

```bash
npm run check:release
```

It verifies that the version markers in three places agree and requires CHANGELOG to contain a section for the current version. It is wired into
`npm test` / `test:all` and before publishing in `publish.yml` — if you forget the CHANGELOG entry, you cannot release.
It is a purely local static check with no network access; non-empty `[Unreleased]` only produces a WARN and does not block day-to-day development.
