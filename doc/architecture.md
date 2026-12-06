# 架构总览

> 适用于 **v6.10.4**。

本文说明 JSQL-NEO 的分层、各层职责与关键文件，以及一次写入 / 查询从入口到落盘的完整路径。目的是让修改者能快速定位"该改哪一层"，而不是逐文件读。

## 分层

```
┌──────────────────────────────────────────────────────────┐
│ 接口层    bin/jsql · lib/tui.js · lib/web_ui.js · wasm/   │
├──────────────────────────────────────────────────────────┤
│ 协议层    lib/multiserver.js                             │
│           mysql_server · pg_server · mongo_server ·      │
│           redis_server                                   │
├──────────────────────────────────────────────────────────┤
│ 兼容层    mysql_compat · sqlite_compat · nedb_compat     │
├──────────────────────────────────────────────────────────┤
│ 引擎层    lib/database.js（事务 / WAL / 生命周期）        │
│           lib/table.js（行存 / 索引 / 约束）              │
│           lib/sql.js（词法 / 语法 / 计划 / 执行）          │
│           lib/query.js · btree.js · row_cache.js ·       │
│           columnar_fast.js                               │
├──────────────────────────────────────────────────────────┤
│ 原生桥    lib/native_client.js（N-API 加载 + stub 回退）  │
│           postinstall.js（预编译产物下载）                │
├──────────────────────────────────────────────────────────┤
│ Rust 核心 nativesrc/jsql-neo-core  ·  jsql-neo-native    │
│           （N-API）· jsql-neo-wasm（wasm-bindgen）        │
└──────────────────────────────────────────────────────────┘
```

依赖方向严格单向：上层可以调用下层，下层不 `require` 上层。协议层只依赖 `Database` 的公开方法，不直接碰 `table.js` 内部结构。

## 目录地图

| 路径 | 职责 | 规模（行） |
| --- | --- | --- |
| `lib/sql.js` | SQL 词法、语法、查询计划与执行 | ~11.7k |
| `lib/database.js` | 连接、事务、WAL、`syncWAL()`、检查点 | ~3.6k |
| `lib/table.js` | 表、索引、约束、批量插入 | ~2.7k |
| `lib/mongo_server.js` / `mysql_server.js` / `pg_server.js` | 三种 Wire Protocol | 1.9k / 1.7k / 1.5k |
| `lib/native_client.js` | 加载 `.node`、导出 stub、暴露 `NATIVE_AVAILABLE` | ~1.3k |
| `lib/multiserver.js` | 单端口首包嗅探网关 | — |
| `lib/query.js` / `btree.js` / `row_cache.js` / `columnar_fast.js` | 过滤编译、B+ 树、行缓存、列存快路径 | — |
| `src/cli/` | CLI 子命令与插件命令 | — |
| `nativesrc/jsql-neo-core` | Rust 引擎：`engine/{memory,hybrid,table}.rs`、`storage/wal.rs` | ~3.4k（全部 Rust） |
| `nativesrc/jsql-neo-native` | N-API 绑定（`src/lib.rs`，399 行） | — |
| `nativesrc/jsql-neo-wasm` | wasm-bindgen 绑定（418 行） | — |
| `wasm/` | 预构建的浏览器产物与 `.d.ts` | — |
| `test/` | 237 个测试文件，含 `issue-*.test.js` 回归 | ~25k |

## 一次写入

1. **入口** —— `db.table('t').insert(row)` 或 `insertMany([...])`（[table.js](../lib/table.js)）。
2. **内存** —— 行写入行存并更新索引；`insertMany` 整批灌完后只触发一次 WAL 记录。
3. **WAL** —— `lib/database.js` 的 `_walLogUpsert` → `_writeWAL`。默认 `walSyncInterval: 20`（毫秒级合并窗口），`0` 表示每条都 `fsync`；需要强制落盘时调用 `db.syncWAL()`。
4. **检查点** —— 累计 `walCheckpointOps`（默认 1000）条后把 WAL 内容合并回快照并截断。

Rust 侧的 `storage/wal.rs` 是同一协议的预留实现，当前 N-API 路径未启用；**实际持久化以 JS 层为准**，这也是"disk 模式插入后要 `stop()` 才会落盘"的原因。

## 一次查询

1. `lib/sql.js` 词法 / 语法分析，生成计划；
2. `lib/query.js` 编译 `WHERE` 为过滤函数（等值 / 范围 / `IN` 走索引，其余全扫）；
3. 行存或列存快路径（`columnar_fast.js`）产出结果行；
4. 协议层把结果编码为 MySQL / PG / Mongo / Redis 的响应帧。

`lib/sql.js` 是最大的单文件，修改 SQL 语义时优先看它的 parser 与 executor 两段；`join`、`savepoint`、`alter table` 都有独立测试锚定。

## 三种引擎

| 入口 | 实现 | 加载方式 |
| --- | --- | --- |
| `Database` | 纯 JS | 直接 `require`，无外部依赖 |
| `NativeJSQL` | Rust N-API | `lib/native_client.js` 加载对应平台的 `.node` |
| `JSQL` | Rust → WASM | `lib/wasm.js` / `wasm/browser.mjs` |

三者 API 对齐，但**没有运行时自动降级**：选哪个由入口决定。预编译 `.node` 覆盖 Linux x64（glibc / musl）、macOS arm64 / x64、Windows x64 / arm64；其它平台加载时只打印 stub 警告，调用 native 方法才抛 `NATIVE_UNAVAILABLE`。

## 多协议网关

`lib/multiserver.js` 在单端口上读首包：MySQL 握手包、PG `StartupMessage`、Mongo `OP_MSG/OP_QUERY`、Redis `RESP` 各自路由到对应 server。协议层共享同一个 `Database` 实例，Redis 使用独立 key 命名空间。`--mysql-only` 可跳过嗅探，直接起 MySQL server。

## 构建与发布

| 命令 | 作用 |
| --- | --- |
| `npm run build:native` | 调用 `scripts/build-native.js` 编译三个 Rust crate |
| `postinstall.js` | 按平台下载预编译 `.node`，失败时保留 stub |
| `node scripts/release.js X.Y.Z` | 原子更新版本标记与 CHANGELOG |
| `npm run check:release` | 发布前元数据门禁 |

CI 矩阵为 Node 18/20/22/24 × Linux / macOS / Windows，另含 Clippy、fmt 与自举验证。Linux ARM 不再提供预编译产物。

## 测试分层

- `test/smoke.js` —— 最小可用性；
- `test/sql-*.test.js`、`null-semantics`、`join`、`savepoint`、`alter-table` —— 语义正确性；
- `test/issue-*.test.js` —— 每个已修复 issue 的回归锚点，新增修复请附一个；
- `test/multiprotocol.test.js` / `mongo-*.test.js` —— 协议与兼容层端到端。

`test:all` 覆盖全部 237 个文件；`test` 是发布门禁用的子集。

## 扩展点

- **插件** —— `lib/plugin.js` + `src/cli/plugin.js`，插件以 CLI 子命令形式挂载（如 `install-systemd`），仓库见 [vexify-org/jsql-plugins](https://github.com/vexify-org/jsql-plugins)。
- **XQL** —— `lib/xql/` 是面向 JS 数组对象的进程内查询层，与 SQL 引擎互相独立，语法见 [XQL 语言参考](xql-language.md)。
