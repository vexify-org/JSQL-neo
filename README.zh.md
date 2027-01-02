# JSQL-NEO

> **面向 Node.js 与浏览器的嵌入式 SQL 数据库** — 一个 Rust 驱动的引擎，同时支持
> MySQL、PostgreSQL、MongoDB、Redis 与 SQL，以 native + WASM + 纯 JS 三种形态发布，并且**零依赖**运行。
> 一个手感可无缝替换的 **SQLite 替代品**，同时还能对接你现有的数据库客户端。

> **v6.12.0** — stable release（稳定版）· [github.com/vexify-org/JSQL-neo](https://github.com/vexify-org/JSQL-neo) · [jsql-neo.js.org](https://jsql-neo.js.org) · [**在浏览器中试用 →**](https://jsql-neo.js.org/#play)

[English](README.md) · 中文

> 🎆 **2026 → 2027** — `COMMIT;` 旧岁，`BEGIN;` 新篇 · **Happy New Year!** 元旦快乐 🥂

![Engines](https://img.shields.io/badge/engines-Native%20%7C%20WASM%20%7C%20Pure%20JS-7ee787)
![MySQL](https://img.shields.io/badge/protocol-MySQL%20compatible-1f6feb)
![PostgreSQL](https://img.shields.io/badge/protocol-PostgreSQL%20compatible-336791)
![Redis](https://img.shields.io/badge/protocol-Redis%20RESP2-f03c15)
![MongoDB](https://img.shields.io/badge/protocol-MongoDB%20Wire%20Protocol-589636)
![TUI](https://img.shields.io/badge/tui-zero--dependency-ff9800)
![ZERO](https://img.shields.io/badge/dependencies-ZERO-8957e5)
![WASM](https://img.shields.io/badge/runs%20in-Browser%20%28WASM%29-79c0ff)

**信任徽章：**

![npm](https://img.shields.io/npm/v/jsql-neo)
![npm downloads](https://img.shields.io/npm/dw/jsql-neo)
![CI](https://img.shields.io/github/actions/workflow/status/vexify-org/JSQL-neo/ci.yml?branch=main&label=CI)
![License](https://img.shields.io/github/license/vexify-org/JSQL-neo)
![Stars](https://img.shields.io/github/stars/vexify-org/JSQL-neo)

---

## 对比一览

| | **JSQL-NEO** | SQLite (better-sqlite3) | LowDB | IndexedDB (browser) | DuckDB |
|---|---|---|---|---|---|
| **纯 JS / WASM** | ✅ Native + WASM + JS | ❌ 仅 native | ✅ | ✅（浏览器） | ❌ native |
| **可在浏览器运行** | ✅ | ❌ | ✅ | ✅ | ⚠️ 经由 WASM |
| **零运行时依赖** | ✅ | ✅ | ✅ | ✅ | ✅ |
| **SQL 方言** | MySQL + PostgreSQL + SQL | SQLite | 无（JSON） | 无（对象存储） | SQL (OLAP) |
| **线协议** | MySQL + PostgreSQL + MongoDB + Redis | 无 | 无 | 无 | 无 |
| **持久化到磁盘** | ✅（WAL + 崩溃恢复） | ✅ | ✅ | ✅ | ✅ |

*上表中只有 JSQL-NEO 既能在浏览器里提供 SQL 数据库，**又**能让你熟悉的
MySQL / PostgreSQL / MongoDB / Redis 客户端通过同一个端口连接到同一个引擎。*

---

## 什么时候不要用 jsql-neo

JSQL-NEO 是单进程的嵌入式引擎，而且很年轻。它适合本地应用、测试、CLI 和原型，但并非万能。
以下情况请改用别的方案：

- **需要复制、故障切换或多节点水平扩展** —— 没有内置复制；请用 PostgreSQL 或 MySQL。
- **依赖 SQLite 扩展生态或文件格式**（FTS5、R-Tree、虚拟表、打开已有 `.db` 文件）—— 请用 SQLite。
- **单库体量极大，或有很多并发写入者** —— 引擎是单进程、内存优先的；请用服务器型数据库。
- **需要经过多年生产检验的存储引擎** —— JSQL-NEO 还年轻；不可丢失的数据请放在 SQLite 或 PostgreSQL。
- **需要面向海量分析数据的 OLAP 引擎** —— 请用 DuckDB。

---

## 演示

![JSQL-NEO terminal demo](doc/demo.gif)

一段真实的 `jsql tui` 会话（v6.5.25）：64 位整数精度、JOIN、NULL 语义、
以及 savepoint 回滚 —— 全部运行在同一个内存引擎里，以深色背景渲染。

[MP4 版本](doc/demo.mp4) · [asciinema 录制](doc/demo.cast)

---

## 🚀 快速开始

### 一行命令安装

```bash
curl -fsSL https://jsql-neo.js.org/setup | bash
```

或在 PowerShell（Windows）中：

```powershell
irm https://jsql-neo.js.org/setup.ps1 | iex
```

### npm 安装

```bash
npm install jsql-neo
```

**JSQL-NEO** 是一个 Rust 驱动的嵌入式数据库，仅有**一个运行时依赖**（`@vexify-org/yaggs`，仅供 `jsql` CLI 的参数解析使用）—— 无需编译原生库，也无需安装系统依赖。它可运行在 Node.js、CLI、Web UI 和浏览器（WASM）中。

- **单端口四协议** — `jsql serve` 同时接受 MySQL、PostgreSQL、MongoDB 和 Redis 客户端；`mysql2`、`pg`、`mongodb` 和 `ioredis` 可直接连接
- **几乎零依赖** — 仅有 `@vexify-org/yaggs`（CLI 参数解析）；无需编译原生库，无需安装系统依赖
- **三种引擎，同一套 API** — `native`（Rust N-API）、`wasm`（同一份 Rust 核心）、`js`（纯 JS）
- **关键平台提供预编译** — 原生插件覆盖 Linux x64（glibc / musl）、macOS arm64 / x64 以及 Windows x64 / arm64。其他平台（包括 Linux ARM）只需使用纯 JS 的 `Database` 或 WASM 的 `JSQL` 入口 —— 同一套 API，无需原生构建
- **O(1) 主键查询与更新** — 哈希索引，无需全表扫描；未建索引的过滤条件在 Rust 侧执行

> **线协议** — MySQL、PostgreSQL、MongoDB 和 Redis 共享同一个监听端口
> （`jsql serve`，默认端口 3306）。服务器会嗅探每个连接的首个数据包，
> 并将其交给对应的协议处理器。MySQL / PostgreSQL / MongoDB 读写同一个
> `Database` 引擎（同一批表），Redis 保留自己的键命名空间。已在 `mysql2`、
> `pg`、`mongodb`（7.x 驱动）和 `ioredis` 上验证；传入 `--mysql-only`
> 可只提供 MySQL 协议。

---

## 功能概览

```
JSQL-NEO: MySQL + PostgreSQL + MongoDB + Redis + SQL
  One port, one engine, all protocols — Node.js / WASM / CLI / Web UI
```

| 功能 | 说明 |
|---|---|
| **Rust 核心** | N-API 原生插件 —— O(1) 主键点查、二进制批量写入、Rust 侧行过滤 |
| **WASM 构建** | 同一引擎可运行于 Node.js 与任何浏览器 |
| **MySQL** | `mysql2`、Sequelize、Knex、TypeORM —— 开箱即用 |
| **PostgreSQL** | `pg`、`psql`、pgAdmin —— SCRAM-SHA-256、JSONB、ILIKE |
| **MongoDB** | `mongodb`、mongosh、Compass —— OP_MSG、BSON、聚合 |
| **Redis** | `ioredis`、`redis-cli` —— 全部数据类型 + TTL |
| **单端口** | 协议嗅探将四类客户端路由到同一份数据 |
| **零依赖 TUI** | `jsql tui` —— 行编辑、历史记录、Tab 补全、CJK 表格 |
| **Web UI** | 管理控制台 + HTTP API，无前端框架 |
| **WASM** | 浏览器中的完整引擎，无需服务器 |

---

## 快速开始

### 安装

```bash
npm install jsql-neo
```

### 三行代码

```js
const { Database, executeSQL } = require('jsql-neo');

const db = new Database(':memory:');
await executeSQL(db, "CREATE TABLE users (id INT PRIMARY KEY AUTO_INCREMENT, name TEXT)");
await executeSQL(db, "INSERT INTO users (name) VALUES ('Alice')");
const { rows } = await executeSQL(db, "SELECT * FROM users");
console.log(rows); // [[1, 'Alice']]
db.stop();
```

### 交给你的 AI 助手

把下面这段提示词粘贴给你的 AI 编程助手 —— 它包含了让 agent 试用这个包并如实汇报所需的全部信息：

```text
你正在帮我使用 jsql-neo 这个 npm 包。请一步一步来，并在每一步汇报发生了什么。

1. 阅读仓库的 README.md、doc/api-reference.md，需要 SQL 细节时再读 doc/sql-reference.md。
2. 安装这个包：npm install jsql-neo
3. 写一个小的 Node.js 脚本，使用文档里给出的 API：
   const { Database, executeSQL } = require('jsql-neo');
   const db = new Database(':memory:');
   await executeSQL(db, "CREATE TABLE users (id INT PRIMARY KEY AUTO_INCREMENT, name TEXT)");
   await executeSQL(db, "INSERT INTO users (name) VALUES ('Alice')");
   await executeSQL(db, "INSERT INTO users (name) VALUES ('Bob')");
   const { rows } = await executeSQL(db, "SELECT * FROM users");
   console.log(rows);
   db.stop();
4. 运行脚本，汇报实际输出、你安装到的 jsql-neo 版本，以及遇到的任何报错和你的绕过办法。
5. 不要编造 API —— 如果 README 或 doc/ 里没有写，就直说没有，不要猜。
```

### 线协议服务器

```bash
jsql serve --port 3306 --data-dir ./data --no-auth
```

四种协议共享同一端口：

```bash
# MySQL clients (mysql CLI, mysql2, DBeaver, DataGrip …)
mysql -h 127.0.0.1 -P 3306 -u root

# PostgreSQL clients (psql, pg, pgAdmin …)
psql "host=127.0.0.1 port=3306 user=postgres dbname=app"

# MongoDB clients (mongosh, mongodb driver, Compass …)
mongosh "mongodb://127.0.0.1:3306/app?directConnection=true"

# Redis clients (redis-cli, ioredis …)
redis-cli -h 127.0.0.1 -p 3306 PING
```

`--no-auth` 允许不设密码的连接，仅适用于本地开发。不加此参数时，
服务器默认拒绝所有客户端连接；在把端口暴露给任何非本地网络之前，
请先配置好鉴权。

传入 `--mysql-only` 可只提供 MySQL 线协议。

### 浏览器 / WASM

```js
import { JSQL } from 'jsql-neo/wasm/browser.mjs';
const db = new JSQL();
// same API as the Node.js native client
```

### 🦀 NativeJSQL

纯 Rust 原生绑定 —— 运行 JSQL-NEO 性能最高的方式：

- **低抽象开销** —— 直接调用 Rust 核心
- **批量操作** —— 在 20 万行数据上实测约 70 万行/秒（每批 5k 执行 `INSERT`）
- **自动内存管理**，配合智能缓存

**安装：**

```bash
npm install jsql-neo
```

**用法：**

```javascript
const { NativeJSQL } = require('jsql-neo');
const db = new NativeJSQL();          // :memory: — persist by passing a path
await db.start();
```

#### 列式批量写入（beta）

`insertColumns(table, columns)` 将类型化数组直接交给 Rust —— 不经过 JSON，
也不构造行对象。字符串使用 `{ offsets: Uint32Array, data: Uint8Array }`，
其中 `offsets` 是相对于 `data` 缓冲区的 UTF-8 **字节**偏移（而非字符偏移）：

```javascript
await db.createTable('users', {
  age: 'integer',
  score: 'float',
  name: 'string',
});

await db.insertColumns('users', {
  age: new Int32Array([30, 25, 41]),
  score: new Float64Array([1.5, 2.25, 3.75]),
  name: {
    offsets: new Uint32Array([0, 5, 8, 14]),
    data: Buffer.from('AliceBob张三'),
  },
});
```

列也可以是 `vmemex` 共享内存池（`open()` / `alloc()`）的视图，此时数据在边界两侧
都不会被拷贝。支持的类型：`i8`/`u8`/`i16`/`u16`/`i32`/`u32`/`f32`/`f64`/`i64`
TypedArray。缓冲区仅在本次调用期间借用。beta 版本在该路径上不会触发
`beforeInsert` / `afterInsert` 钩子。较旧的、不含 `jsqlInsertColumns` 的原生二进制
会自动回退到 `insertMany`。

### 存储模式

| 模式 | 用法 | 适用场景 |
|---|---|---|
| 内存 | `new Database(':memory:')` | 测试、缓存 |
| 磁盘 | `new Database('./data/app', { mode: 'disk' })` | 生产持久化 |
| 混合 | `new Database('./data', { mode: 'hybrid', flushInterval: 3000 })` | 性能 + 持久性 |

文件模式（`new Database('./data/db.json')`）**不是**只在退出时才写入的内存存储。
每次 `insert` / `insertMany` / `update` / `updateById` / `remove` / `removeById` /
`softDelete` / `truncate` 都会向 `<file>.wal` 追加一条 JSONL 记录并写入内核后才返回，
因此 `kill -9` 不会丢失任何已经提交的数据。`fsync` 会合并到一个很短的时间窗口
（`walSyncInterval`，默认 20 ms），这样批量逐行写入不必每行都付一次磁盘刷写代价——
把该项设为 `0` 可获得最严格的逐次写入 `fsync` 行为（大致慢一个数量级）。每次插入仍会
追加自己的记录；当你在某个确切时刻需要持久性屏障时，`db.syncWAL()` 会立即执行一次轻量
`fsync`（不含快照）。`save()` / `close()` / `stop()` 会对 WAL 做 checkpoint（写完整快照、
`fsync`，然后截断），并且总是先刷出尚未落盘的时间窗口。文件模式下 WAL 默认开启——
如需旧语义可传 `wal: false`，或用 `walCheckpointOps` 调整自动 checkpoint（默认 1000，
`0` 表示禁用）。目录模式（`mode: 'disk' | 'hybrid'`）与加密（`encryptKey`）数据库
默认不开启 WAL，除非你显式设置 `wal: true`，因为 WAL 是明文。

> **旧版单文件路径说明（主 `Database` 入口）：** 当 `autoSaveInterval` 为 0（默认值）时，
> 每次写入都会立即调用 `save()`，它会写出完整快照并执行 checkpoint——因此 `<file>.wal`
> 帧只短暂存在，在调用返回后无法观察到；`walCheckpointOps` / `walSyncInterval` /
> `syncWAL()` 在这条路径上没有额外效果（持久性仍然来自同步快照）。上文描述的 WAL 帧
> 在 `compat/v1` 文件模式路径下仍可观察到（或者设置 `autoSaveInterval > 0`，
> 让帧累积到定时器触发）。

---

## 查询结果

`db.query()` / `executeSQL()` 返回**一份结果的三种形态**：

```js
const r = await db.query('SELECT city, COUNT(*) AS c FROM users GROUP BY city');
r.columns   // ['city', 'c']
r.rows      // [['LA', 1], ['NY', 2]]
r.raw       // [{ city: 'LA', c: 1 }, { city: 'NY', c: 2 }]
```

`raw` 是 `rows` 的对象形式：它的键恰好就是 `columns`，其中包括计算列、聚合列和标量子查询列。
它**不是**投影前的源行。对于 SELECT 结果，`raw.length === rows.length` 始终成立；
非 SELECT 语句可能省略 `raw`。

检查当前安装实际使用的是哪个原生插件：

- `jsql native status` — tag/版本是否匹配（`0` = OK，`1` = 不匹配或未验证）
- `jsql native verify` — 重新计算磁盘上 `.node` 的哈希，与安装时记录的校验和比对，
  这样被替换或损坏的二进制也能被发现。`--json` 输出结构化结果，便于 CI 使用。
  状态：`OK` / `MISMATCH` / `CORRUPT` / `MISSING` / `UNVERIFIED` / `UNREADABLE`。
- `jsql native refresh` — 重新获取经校验和验证的插件

## SQL 函数

完整参考：[doc/sql-reference.md](doc/sql-reference.md)。

| 分组 | 函数 |
| --- | --- |
| JSON | `JSON_EXTRACT`、`JSON_CONTAINS`（路径 + 类型敏感）、`JSON_SEARCH`（大小写敏感，LIKE 通配符）、`JSON_SET`、`JSON_REMOVE`、`JSON_MERGE_PATCH`、… |
| 日期 / 时间 | UTC 挂钟语义；`TO_DAYS`, `FROM_DAYS`, `TO_SECONDS`, `TIME_TO_SEC`, `SEC_TO_TIME`, `DATE_ADD`, `DATE_FORMAT`, `TIMESTAMPDIFF`, … |
| 进制 / 工具 | `BIN`, `OCT`, `HEX`, `UNHEX`, `CONV`, `BIT_LENGTH`, `CRC32`, `QUOTE`, `FIND_IN_SET`, `INSERT`, `FORMAT`, `INET_ATON` / `INET_NTOA`, `MAKE_SET`, `EXPORT_SET`, `SOUNDEX` |
| 精确整数 | 超过 `2^53` 的值通过 BigInt 保持精确；整数数学函数走精确路径，浮点函数返回 DOUBLE |

`JSON_TYPE` / `JSON_DEPTH` 遵循 **MySQL 语义**：`JSON_TYPE` 返回大写名称
（`OBJECT`、`ARRAY`、`STRING`、`INTEGER`、…），`JSON_DEPTH` 对标量或空容器返回 1，
对非空对象/标量数组返回 2。详见 SQL 参考文档。

## 列式存储（一次性转换）

```js
db.convertToColumnar('events');   // split each column into its own array
db.convertToRow('events');        // back to row storage
```

它是一个**派生的内存视图**，而非磁盘格式：任何写入都会使其失效（读取会回退到行存储），
因此两者永远不会不一致。聚合和单列 `GROUP BY` 直接扫描列数组（不构造行对象）。

点查实测**比 DuckDB 快 2.7–6.5 倍**；聚合目前**慢 2–6 倍**（在向量化列路径之前是慢
36–70 倍）。仍然落后——不会声称相反。`JOIN` 后再聚合**尚未**优化，会回退到行路径。
真实数据与限制见：[doc/columnar.md](doc/columnar.md)。

## 向量检索

内置在 SQL 引擎里的向量检索（v6.12）：`VECTOR(n)` 列类型、可用在 `SELECT` / `WHERE` /
`ORDER BY` 里的距离函数，以及一次调用完成 k 近邻查询的 JS API。

```sql
CREATE TABLE docs (id INT PRIMARY KEY, title TEXT, embedding VECTOR(3));
INSERT INTO docs VALUES (1, 'cat', '[1, 0, 0]'), (2, 'dog', '[0, 1, 0]');

SELECT id, title,
       VECTOR_DISTANCE(embedding, '[1,0,0]', 'cosine') AS dist
FROM docs ORDER BY dist LIMIT 2;
```

```js
await db.insert('docs', { id: 3, title: 'cow', embedding: [0.9, 0.1, 0] });
const hits = await db.vectorSearch('docs', 'embedding', [1, 0, 0], { k: 2, metric: 'cosine' });
// => [{ row: {...}, distance: 0 }, ...]
```

函数：`VECTOR_DISTANCE(a, b[, 'cosine'|'l2'|'inner'])`、`COSINE_SIMILARITY`、`COSINE_DISTANCE`、
`L2_DISTANCE`、`INNER_PRODUCT`、`VECTOR_NORM`、`VECTOR_DIMS`。写入时做校验（有限数值、维度必须
匹配），以规范 JSON 数组文本存储，快照 / WAL / 导出导入 / 各线协议都能原样往返。检索为**精确
扫描**（暴力计算），6.12 暂无 ANN 近似索引。细节与限制见：[doc/vector-search.md](doc/vector-search.md)。

## ELF 字节码引擎（beta）

`.elf` 文件本身就是容器：一个 `PT_LOAD`（R|X）覆盖整段载荷；加载时对其 `mmap`，
然后把代码切片零拷贝交给引擎——不做复制，也不在加载期解析指令。

```js
const { elfvm } = require('jsql-neo');

elfvm.run('./program.elf');       // Cranelift JIT, compiled to host machine code
elfvm.run('./fib.elf', 30);       // pass arguments when the entry declares parameters (must be safe integers)
elfvm.runInterp('./program.elf'); // per-instruction interpreter, bounds-checked throughout
```

结果统一是 i64 精确的 `BigInt`。同一段字节码在两条路径上产生逐值一致的结果。

**文件布局**（小端）：`0x00` Elf64_Ehdr（ET_EXEC，`e_machine=0xE1F0`）·
`0x40` Elf64_Phdr（PT_LOAD，offset 0，R|X）· `0x78` 载荷头（`"ELFV" | ver |
flags | code_len | entry`）· `0x88` 字节码。

**ISA**：栈式 i64，`PUSH/DUP/DROP`、`ADD/SUB/MUL/DIV/MOD/NEG`、`EQ/LT/LE`、
`JMP/JZ/JNZ`、`CALL u32 argc u8` / `RET`、`LOAD/STORE u16`、`PRINT`。

实测（本机，2,000,000 次循环）：解释器 974 ms（2.05 Miters/s），JIT 10.4 ms
（191 Miters/s），**93×**，两者结果一致。JIT 在编译期做静态深度分析（操作数栈
上下界、局部槽索引、调用元数），越界字节码直接拒绝；`DIV/MOD` 除零会返回 JS
错误，而不会让进程收到 `SIGFPE`。递归深度仍受宿主线程栈限制，不可信输入请使用
`runInterp`。

## ✨ XQL 集成

用 [XQL](https://github.com/vexify-org/XQL) 查询 JSQL 表：把 SQL 直接接到文档上，
支持等值 hash 索引与范围 range 索引，速度不低于手写 JS 循环，并支持管道式语法。

```js
const { NativeJSQL } = require('jsql-neo');
const db = new NativeJSQL();
await db.start();

db.use(require('jsql-neo/lib/plugins').xql());

// standard SQL
const rows = await db.xql('SELECT name FROM users WHERE age > 18 ORDER BY name');
// pipe style (same semantics)
const pipe = await db.xql('FROM users |> WHERE age > 18 |> SELECT name |> ORDER BY name');

// indexes: equality → hash index O(1), range → ordered index O(log n + k)
db.xqlIndex('users', 'id');
db.xqlIndex('users', 'score', 'range');
```

写入（INSERT / UPDATE / DELETE）后 XQL 缓存自动失效，下次查询时重建；XQL 只读、
不做写回——数据的唯一权威仍是 JSQL 引擎。详见 [PLUGINS.md](PLUGINS.md#xql-plugin)。

---

## 网络访问

**CLI 启动路径完全不发起网络请求**——查询、脚本和 `jsql serve` 全部在本地进行。
外部访问仅限于你显式调用的命令，而且源码中每个这样的调用点都带有 `NETWORK:` 注释，
说明为什么它无法在本地完成：

| 命令 / 时机 | 目标 | 为什么需要网络 | 如何禁用 |
| --- | --- | --- | --- |
| `jsql star` | `auth.vexify.top` + GitHub | OAuth 授权必须经过服务端 | `JSQL_OFFLINE=1` |
| `jsql star --token-check` | `api.github.com` | star 状态只存在于 GitHub 账号上 | `JSQL_OFFLINE=1` |
| `jsql update` | `registry.npmjs.org` | "是否有新版本"只存在于 registry | `JSQL_OFFLINE=1` |
| `jsql plugin list\|search\|info\|install` | `registry-beta.vexify.top` | 插件目录只存在于远端 | `JSQL_OFFLINE=1` |
| `npm install`（postinstall） | GitHub releases（`github.com`） | 预编译的 Rust `.node` 不在 npm 包内 | `JSQL_NO_NATIVE_DOWNLOAD=1` 或 `JSQL_OFFLINE=1` |

`npm install` 会从官方 GitHub release 主机下载预编译插件，并用发布的 `SHA256SUMS`
进行校验；不匹配（或缺少清单）会中止下载。**默认不使用任何第三方镜像。** 如果
`github.com` 不可达，你可以显式启用代理：

| 变量 | 含义 |
| --- | --- |
| `JSQL_GHPROXY` | 逗号分隔的代理前缀，按顺序尝试（例如 `https://gh-proxy.com/`）。为空/未设置 = 仅直连。 |
| `JSQL_GHPROXY_TOKEN` | 可选的 bearer token，**只**会发送给 `JSQL_GHPROXY` 中列出的代理源（绝不发给 `github.com`，也绝不在跨源重定向时发送）。 |
| `JSQL_NATIVE_SHA256` | 直接固定期望的摘要值，而不读取 `SHA256SUMS`。 |

`JSQL_OFFLINE=1` 一次性禁用所有外部请求；受影响的命令会报告原因，而不是静默失败。
回环流量（`jsql serve` 与客户端 / Web UI 之间的 `127.0.0.1` 链路）不属于外部访问，
不受影响。

`jsql native status|refresh|verify` **完全在本地完成**——它读取 `native/.installed.json`
并对磁盘上的插件计算哈希。`verify --json` 适合用作 CI 门禁。详见 [doc/cli.md](doc/cli.md)。

## 仓库结构

| 路径 | 说明 |
|---|---|
| `lib/` | 核心 JS 引擎：`Database`、`executeSQL`、查询规划、索引、WAL、列式视图、插件 |
| `bin/` | `jsql` CLI 入口：命令注册、旗标解析与分派（`jsql`、`jsql serve`、TUI、Web UI 启动器） |
| `src/cli/` | 由 `bin/jsql` 加载的插件子命令模块 |
| `wasm/` | 预构建 WASM 包与浏览器入口（`wasm/browser.mjs`） |
| `nativesrc/` | Rust 工作区：核心引擎、N-API 原生插件、WASM 绑定 |
| `test/` | Node 测试套件（`npm test`） |
| `doc/` | 文档：API 参考、SQL 参考、架构、线协议 |
| `examples/` | 可运行示例：浏览器、ORM、playground |
| `bench/` | 基准测试 |
| `scripts/` | 构建、发布与维护脚本 |

---

## 📖 文档

详细文档位于 `doc/` —— 点击阅读。

| 文档 | 说明 |
|---|---|
| [doc/index.md](doc/index.md) | 概览、架构、概念 |
| [doc/why.md](doc/why.md) | 为什么有 JSQL-NEO、设计哲学 |
| [doc/architecture.md](doc/architecture.md) | 分层、文件地图、读写路径、引擎选择 |
| [doc/comparison.md](doc/comparison.md) | 与 li 编译器项目的工程指标对比 |
| [doc/quick-start.md](doc/quick-start.md) | 安装、API 基础、Web UI |
| [doc/multiprotocol.md](doc/multiprotocol.md) | 单端口多协议服务器、嗅探逻辑 |
| [doc/mysql.md](doc/mysql.md) | MySQL 协议：鉴权、系统变量、语法、FAQ |
| [doc/postgresql.md](doc/postgresql.md) | PostgreSQL 协议：SCRAM-SHA-256、wire v3、SQLSTATE |
| [doc/mongodb.md](doc/mongodb.md) | MongoDB 协议：BSON、命令、操作符、聚合 |
| [doc/redis.md](doc/redis.md) | Redis 协议：数据类型、命令、TTL、快照 |
| [doc/api-reference.md](doc/api-reference.md) | 完整 API：`Database`、`executeSQL`、配置项 |
| [doc/sql-reference.md](doc/sql-reference.md) | SQL：语句、数据类型、函数、操作符、索引 |
| [doc/xql-language.md](doc/xql-language.md) | XQL：进程内数组查询语言参考 |
| [doc/cli.md](doc/cli.md) | CLI：`jsql tui`、`jsql serve`、`jsql ui` |
| [doc/columnar.md](doc/columnar.md) | 列式视图：使用场景、限制、DuckDB 基准测试 |
| [doc/vector-search.md](doc/vector-search.md) | 向量检索：`VECTOR(n)` 类型、距离函数、KNN 查询与限制 |
| [doc/changelog.md](doc/changelog.md) | 发布说明 |
| [doc/release.md](doc/release.md) | 发布流程：版本号、标签、npm 渠道、回填 |
| [doc/OPEN-ISSUES-TODO.md](doc/OPEN-ISSUES-TODO.md) | issue 进度与逐条修复日志 |

---

## 🤝 贡献与许可

Apache-2.0 许可 —— 欢迎贡献！

- **GitHub:** [vexify-org/JSQL-neo](https://github.com/vexify-org/JSQL-neo)
- **插件：** [vexify-org/jsql-plugins](https://github.com/vexify-org/jsql-plugins) —— 例如用 `install-systemd` 做 systemd 托管
- **Issue：** [提交 issue](https://github.com/vexify-org/JSQL-neo/issues)
- **PR：** Fork → 建分支 → PR —— 感谢！
- **贡献指南：** [CONTRIBUTING.md](CONTRIBUTING.md)
- **贡献者：** [CONTRIBUTORS.md](CONTRIBUTORS.md)
- **插件列表：** [PLUGINS.md](PLUGINS.md)
- **开发容器：** [jsql-neo/devbox](https://github.com/jsql-neo/devbox) —— 可复现的开发环境（Docker/devcontainer）
- **行为准则：** [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)
- **支持：** [SUPPORT.md](SUPPORT.md) —— 在哪里提问、受支持的版本
- **邮箱：** [support@vexify.top](mailto:support@vexify.top)
- **治理：** [GOVERNANCE.md](GOVERNANCE.md) —— 角色、决策、发布
- **引用：** [CITATION.cff](CITATION.cff)
- **安全：** [SECURITY.md](SECURITY.md) —— 请按[要求的格式](doc/vuln-report-format.md)私下报告至 vbot@tinkmail.me
