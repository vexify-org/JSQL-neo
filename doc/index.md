# JSQL-NEO Documentation

> Complete offline documentation site · current version **v6.12.0** (2027-01-01)

## 📚 Documentation Navigation

| Document | Contents |
| --- | --- |
| [Quick Start](quick-start.md) | Installation, minimal example, Web UI |
| [Why JSQL-NEO](why.md) | Design trade-offs and positioning |
| [Architecture Overview](architecture.md) | Layer diagram, directory map, read/write paths, engine selection |
| [Comparison: JSQL-NEO vs li](comparison.md) | Engineering metrics comparison and gap analysis |
| [API Reference](api-reference.md) | `Database` / `Table` / `executeSQL` / configuration options, security policy |
| [SQL Reference](sql-reference.md) | DDL / DML / types / full function list / operators / indexes |
| [XQL Language Reference](xql-language.md) | In-process array query layer: syntax, functions, limits |
| [CLI Commands](cli.md) | `serve` / `tui` / `ui` / `native` / `star` / `update` / `plugin`, offline mode |
| [Multi-Protocol Server](multiprotocol.md) | Four protocols on a single port, first-packet sniffing logic |
| [MySQL](mysql.md) | Authentication, system variables, syntax, FAQ |
| [PostgreSQL](postgresql.md) | SCRAM-SHA-256, wire v3, SQLSTATE |
| [MongoDB](mongodb.md) | BSON, commands, operators, aggregation |
| [Redis](redis.md) | Data types, commands, TTL, snapshots |
| [Columnar (one-click conversion)](columnar.md) | Use cases, limitations, real benchmarks against DuckDB |
| [Vector Search](vector-search.md) | `VECTOR(n)` type, distance functions, KNN queries, limits |
| [Changelog](changelog.md) | Summary of key version changes |
| [Issue Fix Progress](OPEN-ISSUES-TODO.md) | Historical issue statistics and per-item fix details |
| [Release Process](release.md) | Version numbers, tags, npm channels, artifact backfill |
| [Contributing Guide](../CONTRIBUTING.md) | Environment setup, testing, commit and release conventions |
| [Contributors](../CONTRIBUTORS.md) | Maintainers and contribution records |
| [Plugins](../PLUGINS.md) | Plugin list, `install-systemd`, etc. |
| [Code of Conduct](../CODE_OF_CONDUCT.md) | Community behavior standards |
| [Support](../SUPPORT.md) | Help channels, supported version ranges |
| [Governance](../GOVERNANCE.md) | Roles, decision-making, release responsibilities |
| [Security Policy](../SECURITY.md) | Vulnerability reporting process and supported versions |
| [Vulnerability Report Format](vuln-report-format.md) | Email template (bilingual) and automatic validation rules |
| [Root CHANGELOG](../CHANGELOG.md) | Complete item-by-item change log |
| [README](../README.md) | Project overview and quick start |

## ⚡ Core Features at a Glance

| Feature | Description |
| --- | --- |
| Multi-protocol | MySQL / PostgreSQL / MongoDB / Redis share one port (`jsql serve`, first-packet sniffing) |
| Light dependencies | Zero runtime dependencies for the core engine; only CLI argument parsing uses `@vexify-org/yaggs` (degradable) |
| Three engines | Native (N-API) / WASM / Pure JS |
| Storage modes | Memory / Hybrid / Disk |
| Crash safety | Single-file mode writes one WAL step per write: every write is appended to the kernel, fsync is coalesced by window, and `save()`/`close()` only perform checkpoints |
| Vector search | `VECTOR(n)` type, cosine/L2/inner-product distance functions, KNN via SQL or `db.vectorSearch()` |
| Built-in UI | Zero-dependency web admin interface + HTTP API |
| TUI | Interactive terminal with Tab completion and CJK alignment |
| XQL plugin | Built-in `xql`, hash / range indexes + pipeline-style queries |
| Compatibility layer | `jsql-neo/compat/v1` provides the nostalgic 1.0.0 API |
| Offline by default | Zero external network requests at CLI startup; `JSQL_OFFLINE=1` disables all external access |
| Release gate | `npm run check:release` blocks publishing packages that "forgot the CHANGELOG section" |

## 🔧 SQL Capabilities

See the [SQL Reference](sql-reference.md) for the complete list of SQL functions and examples, including:

- **JSON**: `JSON_EXTRACT` / `JSON_CONTAINS` (path and type sensitive) /
  `JSON_SEARCH` (case sensitive + LIKE wildcards) / `JSON_SET` / `JSON_MERGE_PATCH`, etc.
- **Date and time**: UTC wall-clock time basis; `TO_DAYS` / `FROM_DAYS` / `TO_SECONDS` /
  `TIME_TO_SEC` / `SEC_TO_TIME` / `DATE_ADD` / `DATE_FORMAT` / window date functions
- **Radix and utilities**: `BIN` / `OCT` / `HEX` / `UNHEX` / `CONV` / `CRC32` /
  `QUOTE` / `FIND_IN_SET` / `INSERT` / `FORMAT` / `INET_ATON` / `INET_NTOA` /
  `MAKE_SET` / `EXPORT_SET` / `SOUNDEX`
- **Exact integers**: values `>2^53` keep precision via BigInt; math functions with integer semantics take the exact path,
  while floating-point functions return DOUBLE
- **Query results**: the `columns` / `rows` / `raw` representations all point to the same result,
  and the keys of `raw` are exactly `columns`

## 🌐 Online Resources

- [Official site jsql.vexify.top](https://jsql.vexify.top)
- [GitHub repository](https://github.com/vexify-org/JSQL-neo)
- [npm package](https://www.npmjs.com/package/jsql-neo)
- [PLUGINS.md](../PLUGINS.md) — plugin system
