# 变更日志

> 当前版本：**6.10.5**（2026-12-07）
>
> 本页按版本倒序汇总**关键 / 重要变更**（安全修复、数据损坏修复、新功能、破坏性变更）。
> 逐条完整记录见根目录 [CHANGELOG.md](../CHANGELOG.md)。

## [Unreleased]

> 尚未发布：本页仅在发版时由根目录 CHANGELOG.md 同步生成。

## 6.10.5 — 2026-12-07

### Added
- 普通二级索引同时维护有序 B-Tree，`ORDER BY` + 索引走有序扫描；范围谓词下推 B-Tree，keyset 分页走索引范围（#715 #716，PR #725）。
- WASM 引擎接受 `CREATE INDEX` / `DROP INDEX`（会话内登记，UNIQUE 明确拒绝）（#717，PR #725）。

### Changed
- 深分页只物化目标区间（10 万行 `OFFSET 90000`：80ms → 31.5ms）；WASM 行还原计划缓存约提升 20%。
- bindings（WASM/NATIVE）对象 API 与纯 JS 对齐（audit12 A 组，PR #730）。
- 版本 6.10.4 → 6.10.5，同步更新文档标注。

### Fixed
- audit12 批次（PR #726–#734）：线协议应答精度与外键错误码、持久化/迁移残留与版本护栏、软删唯一键与触发器回滚、日期 epoch 比较 / `INSERT SET` / DISTINCT CI 折叠、PG `EXCLUDED` 与 JSON 参数、断线孤儿事务、`COLLATE bin` 与 Mongo `_id` schema 隔离。
- 变异覆盖测试补强（PR #724）。

## 6.10.4 — 2026-12-06

### Fixed
- **audit9 批次（64 条缺陷）**：MySQL/PG/Mongo/Redis wire 协议修复、崩溃恢复（WAL checkpoint、savepoint 不复活）、事务守卫、唯一索引存量查重、数组/object 列类型校验等。
- **audit10 批次（G1–G9）**：allowWrites 阀门、插件异步安装回滚、分组窗口聚合、参数绑定、端口校验、PG 路由与 DCL、备份导出视图等。

### Changed
- 版本 6.10.3 → 6.10.4，同步更新文档标注。

## 6.10.3 — 2026-12-03

### Changed
- `lib/xql` 同步上游 `vexify-org/xql` v0.3.1：新增 `{ copy: true }` 结果拷贝防护，并保留 #406 索引身份缓存键等本地修复；顺带清理 `index.js` 的 CRLF / NUL 字节。

### Fixed
- #423 存储层错误码归一；#489 CLI 优雅关闭；#515 标量包裹窗口聚合；#531 XQL 索引缓存失效导致同名集合重载后漏行。

## 6.10.2 — 2026-11-30

## 6.10.1 — 2026-11-24

### Fixed
- #477 无主键表的 WAL 批量插入不再写整表镜像，100 万行 WAL 由约 210MB 降至 20MB，恢复吞吐大幅提升。

## 6.10.0 — 2026-11-24

### Changed
- #475 批量写入热路径提速（bigintJson 快路径、insertMany 计划外提、B-Tree 顺序追加）。
### Fixed
- #476 WAL 回放按表缓存主键映射，消除批量 upsert 的 O(n²) 恢复。

## 6.9.1 — 2026-11-24

### Added
- #474 `Database#syncWAL()`：只对已写入的 WAL 记录执行 fsync 的轻量持久化屏障。

## 6.9.0 — 2026-11-24

### Changed
- #472 WAL 改为常驻追加句柄 + 批量 write + fsync 窗口合并（默认 20ms），单条写入吞吐约 25×。
### Fixed
- #473 检查点前先 fsync 并关闭句柄，避免写入已 unlink 的旧 inode。

## 6.8.27 — 2026-11-24

### Fixed
- #445–#469 软删除恢复、复合唯一索引落盘（__uniqueGroups__）、事务内 DDL 回滚清理、
  meta.json 原子写、CSV/JSON 导入白名单投影、递归 CTE JOIN、WAL 事务帧回放、
  窗口 DISTINCT 去重、目录级文件锁，以及 PG/MySQL/Mongo/Redis 多协议与类型修复。

## 6.8.26 — 2026-11-23

### Fixed
- #327–#419 WebUI 状态码（400/404/500）、RENAME COLUMN/TABLE 约束改写、
  CSV 行宽 warnings、Mongo BSON Int64 无损往返与ListIndexes、PG 状态码与类型 OID、
  聚合/窗口/INSERT SELECT 语义、Redis 类型校验、tui 与插件钩子等大批修复。

## 6.8.25 — 2026-11-23

### Fixed
- #322–#325 CASE 基表达式与 WHEN/THEN 二元表达式、窗口 OVER 二元表达式、
  YEARWEEK 默认 mode=0、CAST(... AS DECIMAL(p,s)) 负数半值舍入。

## 6.8.24 — 2026-11-22

### Fixed
- #247 无原生模块时 disk 模式由纯 JS 引擎承载；#295 文件锁默认开启；
  #277 PostgreSQL Bind 结果格式码生效。

## 6.8.23 — 2026-11-22

### Fixed
- #258 标量子查询多行报 1242；#293 JSON_ARRAYAGG/JSON_OBJECTAGG；
  #298–#300 TUI 宽度覆盖 emoji、转义引号、历史文件不内嵌 pid。

## 6.8.22 — 2026-11-22

### Fixed
- #267 VARCHAR 长度按 Unicode 码点；#265 sqlite 嵌套 transaction 用 SAVEPOINT；
  #294 WASM stop/start 清理表元数据；#273/#307 MySQL prepare 元数据与 COM_FIELD_LIST。

## 6.8.21 — 2026-11-22

### Fixed
- #271 MySQL 列 flags；#275/#276 PG CancelRequest 与 Bind 参数校验；
  #278 Mongo batchSize/getMore；#283 未知聚合 stage 报 40324。

## 6.8.20 — 2026-11-22

### Fixed
- #296/#297 sqlite columns 类型与空串 no-op；#306 MySQL ColumnDefinition41 schema；
  #279/#282 Mongo $push 选项与 $unwind 标量展开。

## 6.8.19 — 2026-11-22

### Fixed
- #272/#274 MySQL COM_INIT_DB 与 errno/SQLSTATE 映射；
  #308–#311 PG DDL tag、ParameterDescription 与 BOOLEAN typlen。

## 6.8.18 — 2026-11-22

### Fixed
- #286/#287 Redis SET 选项互斥与原型链成员；#280/#281 Mongo count skip 与 listIndexes 方向；
  #310 PG 密码错误 SQLSTATE 28P01。

## 6.8.17 — 2026-11-22

### Fixed
- #253 mysql_compat 多结果集；#254 PG Describe/Close 名称解析；
  #261 列存三值逻辑；#268 AUTO_INCREMENT 0；#269 INSERT IGNORE 行级 warning。

## 6.8.16 — 2026-11-22

### Fixed
- #255 Mongo ordered 插入；#256/#257 日期函数 NULL；#266 DECIMAL 标度；
  #270 整型列小数四舍五入。

## 6.8.15 — 2026-11-22

### Fixed
- #259/#260 目录模式 WAL 回放与 encryptKey 静态加密；#262 表损坏显式报错；
  #263 WAL 追加失败上报；#264 sqlite exec 多语句。

## 6.8.14 — 2026-11-22

### Fixed
- #248 批量 ON DUPLICATE KEY UPDATE 按行累加；#249 SET DEFAULT；
  #250 updateById 约束校验；#251 字符串 CHECK；#252 ADD COLUMN NOT NULL 回填。

## 6.8.13 — 2026-11-22

### Fixed
- #301 HTTP 客户端超时；#302 NeDB 索引 API；#303 插件钩子回写；
  #304 Cache.expire 负数报错；#305 重复键错误消息统一。

## 6.8.12 — 2026-11-22

### Fixed
- #284/#285 BSON 整数与 Binary 编码；#290 位非 64 位语义；
  #291/#292 GROUP BY / ORDER BY 类型归一。

## 6.8.11 — 2026-11-22

### Fixed
- #243 CAST 大整数精度；#245 UNIQUE/PRIMARY ci 口径统一；#246 RENAME TABLE 外键；
  #288/#289 SUBSTRING/INSERT 字符串函数按码点处理。

## 6.8.10 — 2026-11-22

### Fixed
- #312 Mongo $group 累加器；#313 Redis EXPIRE 条件选项；#315 listIndexes nsNotFound；
  #316 负 limit；#320 encryptKey 字节长度校验。

## 6.8.9 — 2026-11-22

### Fixed
- #314 LPOP/RPOP count 严格校验；#317 REGEXP 错误码；#318 LPAD/RPAD NULL；
  #319/#321 Cache 与数据文件定时器 unref。

## 6.8.8 — 2026-11-21

### Fixed
- PG aborted 事务 SET、CSV 字面量 \N、BOM 表头、Redis 二进制误判、Mongo 二级唯一索引 UPDATE。

## 6.8.7 — 2026-11-21

### Fixed
- #238 formatDate 重复格式符；#239 DATE 四位年份 0001-0099；
  #240 聚合 columnTypes 按别名误匹配；#241 Cache.keys 转义。

## 6.8.6 — 2026-11-21

### Fixed
- SQL 引擎/函数/列存、MySQL/PG/Redis/Mongo 协议、兼容层与 IO 工具批量修复（#188–#237）。

## 6.8.5 — 2026-11-21

### Fixed
- issue #138–#179 批量修复。

## 6.8.4 — 2026-11-20 (Redis RESP 语义修正)

### Fixed
- **SET 过期/选项校验**（#157、#158）：EX/PX 非正值报错；NX+XX 互斥、重复选项报 syntax error。
- **EXISTS** 对重复 key 去重（#159）。
- **PERSIST** 成功后调度快照（#160）。
- **ZADD/ZINCRBY** 严格浮点校验，拒绝 `1abc` 这类尾随垃圾（#161）。

## 6.8.3 — 2026-11-20 (唯一索引 + 函数补齐 + Redis/SQLite/Mongo 兼容)

### Added
- **中缀 `MOD`**（#142）、`STRCMP` / `BIT_AND|OR|XOR` 聚合 / `JSON_ARRAY_APPEND|INSERT`（#141）。
- **`CREATE UNIQUE INDEX` 强制唯一**（#138）：单列 + 复合唯一约束在 insert/update 生效。

### Fixed
- **JSON_TYPE/JSON_DEPTH 语义与文档对齐**（#139）、`%j` 补零（#140）、
  `INET_NTOA` 越界 NULL（#148）、`ADDDATE/SUBDATE(date,N)` 两参数形式（#149）。
- **Redis 整数语义**（#143–#146）：INCR* 用 BigInt 校验 int64、EXPIRE 拒绝小数、
  LRANGE 双越界负索引、KEYS 支持 glob 字符集合。
- **SQLite get() 遵守 pluck/raw**（#147）。
- **MongoDB 七项**（#150–#156）：更新运算符与未知报错、点路径贯通、find projection、
  $lookup、$unwind preserveNull、字段级 $not、$project 排除式与表达式求值。

## 6.8.2 — 2026-11-20 (SQL 语义修正 + 原生聚合 + 内存/安装修复)

### Added
- **Rust 侧列式聚合 SUM/AVG/MIN/MAX**（#126）：新增 `db.aggregate(table, op, field)`，
  在原生行缓冲区上单遍扫描，避免整表拉回 JS；native 与 WASM 同步导出。
- **二进制整数字面量 `0b1010`**（#118）与标量函数 **`PI()`**（#125）。

### Fixed
- **SQL 语义修正**（#119、#129–#136）：BINARY/CAST AS BINARY 让 LIKE/REGEXP 大小写敏感；
  TIMESTAMPDIFF 负差值向零截断；MAKEDATE 非正天数返回 NULL；MOD 大整数配小数除数不再抛异常；
  NULLIF 按 SQL 类型等值；STR_TO_DATE 回读校验拒绝非法日历日期；ROUND/TRUNCATE 大整数快路径
  支持小数位；CONV 负数按 64 位补码转换；TRIM 省略 remstr 可解析。
- **整型主键 findById 全表扫描**（#123、#124）：`INTEGER PRIMARY KEY` 默认推断自增，
  走 O(1) 的 `jsqlFindById`。
- **live 大表不参与行级 LRU**（#127）：达到阈值后挂 rowCache，按行淘汰。
- **postinstall 死路径与静默失败**（#128）：移除不存在的 server 构建路径，报错出声，
  补齐 darwin-x64 CI 资产。

## 6.8.1 — 2026-11-19 (Mongo 数组字段过滤 + find sort)

### Fixed
- **MongoDB 数组字段过滤语义整体缺失，`find` 静默忽略 `sort`**：`_match` / `find` 命令与
  `_matchRow` / `_matchOperator` / `_compileMatcher` 把数组字段当整值比较，`{tags:"a"}` 对
  `tags:["a","b"]` 永不命中，`$in`/`$nin`/`$ne`/范围同理。现落地元素语义（标量条件在字段值或
  任一数组元素上命中即匹配；范围操作符 null/缺失永不参与比较）；补上 `$all`；`$elemMatch`
  支持标量元素。`find` 先按 `doc.sort` 排序再应用 skip/limit（此前 sort 只在 aggregate 生效，
  sort+分页取错页），`findAndModify` 同步支持 `doc.sort`；排序逻辑抽取为 `sortRows()`。
  `table.js` 编译快路径补齐 `valuesEqual` / `arrayIncludesValue`（`$ne` 用严格 `!==`，同字节
  ObjectId 被误判），并修复 ObjectId 条件被当嵌套对象编译的问题；索引快路径在 schemaless 与
  object/array/json 列上改走全表过滤（索引键只存整字段值，元素命中行会被静默丢弃）。

## 6.8.0 — 2026-11-19 (数学函数补齐 + LOCATE 定位)

### Fixed
- **15 个已声明的数学函数静默返回 NULL**：`LOG` / `LOG10` / `LOG2` / `LN` / `EXP` / `SIN` /
  `COS` / `TAN` / `ASIN` / `ACOS` / `ATAN` / `ATAN2` / `DEGREES` / `RADIANS` / `COT`
  在 `MATH_SCALAR_FNS` 里声明（入参会被转成 number），但 `applyScalarFunction` 的 switch
  缺对应分支，全部落 `default: return null`，例如 `SELECT LOG2(8)` 得到 NULL。
  现在逐个补上分支：`LOG(X)` 为自然对数、`LOG(B, X)` 以 B 为底、`ATAN(Y, X)` 等同
  `ATAN2(Y, X)`；任一参数为 NULL 返回 NULL，定义域外经 `finiteOrNull` 返回 NULL，
  与 `SQRT` / `POWER` 一致。
- **`LOCATE(substr, str, pos)` 忽略第 3 个参数**：三参形式退化成两参，
  `LOCATE('b','abcabc',3)` 返回 2（应为 5）。`codePointIndexOf` 现接受 `startPos`
  （1-based，含起点）从该位置向右扫描，仍返回**绝对**字符位置；`pos < 1` 按 1 处理，
  超出串长返回 0，仍按 Unicode code point 计数（延续 #111 语义）。两参形式与 `INSTR` 不变。

## 6.7.7 — 2026-11-18 (Mongo 持久化修复)

### Fixed
- **无 schema 的 Mongo 集合刷盘后整表丢失**：`createTable(name, {})` 使 `buildEncoders` 产出
  0 个编码器，每行被写成 4 字节空桩，`readTableSync` 又把首个 0 长行当块尾 —— 重启后 0 行。
  空 schema 现从行字段并集生成编码器；同时补 `TYPE.DATE`（此前 BSON 日期落进通用对象分支，
  存成 `{}`）。直连 `createMongoServer({ dataDir })` 引擎改用 `mode: 'hybrid'`。
- **ObjectId 在协议边界被压成 String，孪生 `_id` 互撞丢文档**：BSON 解码把 `0x07` 直接
  `toString('hex')`，ObjectId 与同 24-hex 的 String 被判为重复键，第二篇文档在 insert 时
  静默丢弃（实测两批丢 148/4744 与 164/4824，恰等于孪生对数）。ObjectId 升级为一等类型
  （`lib/objectid.js`）：BSON 编解码、`.jsql` 存储 `TYPE.OID`、全库判等点、`$group` /
  `distinct` 规范键全部类型感知；真重复以 `E11000` writeErrors 显式上报。

## 6.7.6 — 2026-11-17 (行级缓存)

### Changed
- **hybrid / disk 模式改为「一行缓存 + 一行刷盘」**：只把变更行追加到表文件并就地更新
  主键索引；内存里只保留 `{block, off}` 定位符，访问到的行才读盘，冷行按 LRU 逐行回退。
  公共 API 保持不变。

### Fixed
- 主键索引超过单块容量（335 项）后链指针错误，重开数据库丢失后续行。
- 整表压缩后回收文件尾部空洞块，文件不再只增不减。

## 6.7.5 — 2026-11-17 (持久化语义)

### Changed
- **单文件模式一步一个 WAL**：文件模式默认开启 WAL，`insert` / `insertMany` / `update` /
  `updateById` / `remove` / `removeById` / `softDelete` / `truncate` 在变更发生时立刻
  追加 JSONL 并 `fsync`，`kill -9` 不丢已提交写入；`save()` / `close()` / `stop()` 退化为
  检查点（写快照 + 清空 WAL）。内存模式自动禁用；目录模式与 `encryptKey` 加密库仍需显式
  `wal: true`（WAL 为明文）；`wal: false` 保留旧语义。
- 新增 `walCheckpointOps`（默认 1000，`0` 关闭）：WAL 累积到阈值自动检查点，防止日志膨胀。

### Fixed
- WAL 漏记 `insertMany` / `update` / `delete` / `truncate`（含无主键表），崩溃恢复不再丢这些写入。
- `rollback` / `ROLLBACK TO SAVEPOINT` 后崩溃不再「复活」已回滚数据（回滚后立即写回 WAL）。
- WAL 回放按主键幂等覆盖，快照与 WAL 重叠时不会重复插行。

## 6.6.6 — 2026-11-15 (功能 + 文档)

### Added
- **发版元数据门禁** `npm run check:release`：三处版本标记一致 + CHANGELOG 必须含当前版本章节；接进 `npm test` / `test:all` 与 `publish.yml` 发布前，漏写章节就发不了版。纯本地、不联网。
- **5 个日期/时间互转函数**：`TO_DAYS` / `FROM_DAYS` / `TO_SECONDS` / `TIME_TO_SEC` / `SEC_TO_TIME`（此前静默返回 NULL）。
- **16 个 MySQL 工具函数**：`BIT_LENGTH` / `BIN` / `OCT` / `HEX` / `UNHEX` / `CONV` / `QUOTE` / `FIND_IN_SET` / `INSERT` / `FORMAT` / `CRC32` / `INET_ATON` / `INET_NTOA` / `MAKE_SET` / `EXPORT_SET` / `SOUNDEX`（此前静默返回 NULL）。

### Docs
- 重写 [CLI 命令](cli.md)：补 `native status|refresh|verify`、离线模式、`star --token-check`、发版门禁。
- 重写 [文档首页](index.md)：完整导航 + SQL 能力概览 + 离线/门禁特性。
- README 补 SQL 函数清单；本页版本与根 CHANGELOG 对齐，补记 6.6.5 / 6.6.2。

## 6.6.5 — 2026-11-15 (bugfix)

### Fixed
- **#105**：`JSON_CONTAINS` 解析 candidate 并应用 path（委托 `jsonContainsValue`）；`JSON_SEARCH` 改为大小写敏感并支持 LIKE 通配符；`jsonContainsValue` 类型敏感；`jsonPathGet` 支持数组索引与 JSON null。
- **BigInt 精度链**：`mysqlNum()` 缺 bigint 分支致负的大整数变 0；`negate` 保精度；整数语义数学函数走 BigInt 精确路径，浮点函数降级 DOUBLE，不再抛 `TypeError` 或静默算错。
- 新增 41 项回归测试（`test/issue-105.test.js` 22 项、`test/bigint-math.test.js` 19 项）。

## 6.6.4 — 2026-11-15 (bugfix)

### Fixed
- **#101** 自连接（左表未起别名、用原表名引用）INNER/LEFT 结果正确；列引用按实例唯一绑定，不再全部 NULL/空行。
- **#102** 窗口函数 `PERCENT_RANK()` / `CUME_DIST()` 实现（此前恒返回 `NULL`），与 `RANK` 严格一致。
- **#103** 窗口函数 `ORDER BY col DESC` 的 NULL 排序与普通 ORDER BY 统一（NULLS 策略一致）。

## 6.6.3 — 2026-11-14 (bugfix)

### Fixed
- **#86** `ON DUPLICATE KEY UPDATE` 中 `VALUES(col)+1` 表达式正确解析新行值（此前变 `NULL`）。
- **#87** SQLite 兼容 `.raw(true).all()` 不再重复执行（raw 只是输出格式开关）。
- **#88** NeDB 兼容 `$regex` 字符串模式直接作正则源（此前匹配全表）。
- **#89** `LRANGE` 负索引越界钳到 0（与 Redis 一致）。
- **#90** 版本比较支持 4+ 段号 + prerelease 数值比较（`alpha.10 > alpha.9`）。
- **#91** MySQL 多语句（`CLIENT_MULTI_STATEMENTS`）逐条执行，不再被 `maxStatements` 拒绝。
- **#92** 参数绑定混用 `?N` 与 `?` 时按序消费未占用槽（不再错绑/误报 Too many）。
- **#93** PostgreSQL Bind 按参数 OID 解码二进制格式（int4/int8/float8/bool）。
- **#94** 数值列 `LIKE` 先转字符串（`10 LIKE '1%'` 为真）；`NULL LIKE` → UNKNOWN。
- **#95** `COM_PROCESS_INFO` 数据行用 length-encoded string（修复协议失步）。
- **#96** `CAST(x AS DECIMAL(p,s))` 按标度 s 四舍五入。
- **#97** MySQL 路由改写多限定表时每次重算掩码（≥2 个 `db.table` 不再错位）。
- **#98** 字符串列 `MIN`/`MAX` 用字典序且结果保持字符串（与 ORDER BY 一致）。
- **#99** `ON DUPLICATE` 赋值右侧裸标识符按列引用求值（`other=other` 合法 no-op）。

## 6.6.2 — 2026-11-14 (网络策略)

### Added
- 统一网络策略 `lib/network-policy.js` 与 `JSQL_OFFLINE=1` 一键离线开关；
  CLI 启动路径移除同步 `curl api.github.com`（此前最多阻塞 ~9.5 秒）。
- `jsql native status` / `refresh` / `verify`（`--json`）、
  `jsql star --token-check`；出网点统一加 `NETWORK:` 注释说明原因。

## 6.6.1 — 2026-11-14 (bugfix)

### Fixed
- **#77** SQL `WHERE` 对 `BIGINT` 列改用精确数值比较（此前用字符串字典序，`50 > 1000` 误判为真）。
- **#78** `UNION`/`INTERSECT`/`EXCEPT` 去重键改用 BigInt 安全序列化，`bigint` 列不再抛 `TypeError`。
- **#79** `Table.removeById()` 触发 `beforeRemove`/`afterRemove`，`BEFORE DELETE` 触发器按 id 删除时生效。
- **#80** `AND`/`OR`/`XOR` 遵循 SQL 三值逻辑，`UNKNOWN` 正确传播（不再塌缩成 `FALSE`）。
- **#81** NeDB 兼容 `$pull` 使用真实字段名 + NeDB 元素匹配语义（此前硬编码键 `"k"` 为 no-op）。
- **#82** `DATETIME`/`TIMESTAMP` 从字符串输入保留亚秒精度（不再静默截断为整秒）。
- **#83** `BOOLEAN` 列与数字字符串字面量 `'1'`/`'0'` 按 MySQL `BOOL` 数值语义比较。
- **#84** 插件钩子按 `priority` 降序执行（高优先级先跑，此前被注册顺序覆盖）。

## 6.6.0 — 2026-11-13 (语义变更)

### Breaking
- **日期/时间字面量改为以 UTC 为稳定基准**：不带时区标记的日期字面量
### 修改位置
- `lib/date-types.js`：`toUtcDateString` / `toUtcDateTimeString`（原 `toLocal*`）、
### Fixed
- **测试断言时区无关化**：`test/issue-71-72.test.js` 的硬编码 `1577905445`

## 6.5.34 — 2026-11-13

### Fixed
- **#73 `GROUP BY <位置索引>` 被当成常量，所有行塌成一组**：解析器把 `GROUP BY 1`
### Added
- `test/issue-73-76.test.js`：4 个 issue 的 23 条回归断言（每个 issue 覆盖正常行为、

## 6.5.33 — 2026-11-11

### Fixed
- **#69 字符串算术没有按 MySQL 规律做数值前缀转换**：`'5a' + 1` 得到 `"5a1"`
### 测试
- 新增 `test/issue-69-70.test.js`（52 项）：字符串算术、`!` 逻辑非、

## 6.5.31 — 2026-11-10

### Fixed（issue #63~#68，均先在 6.5.30 上复现再动手）
- **#63 `POSITION(substr IN str)` 解析错误**：`IN` 是关键字，通用函数参数
### 测试
- 新增 `test/issue-63-68.test.js`（30 项），Redis 部分用 mock socket 直接调

## 6.5.30 — 2026-11-10

### Fixed
- **#58 `ast.rewrite()` 无法替换根节点**：根节点 `parent === null` 时替换被
### Added
- `test/issue-59.test.js`、`test/issue-60.test.js` 回归测试（#58 测试已存在）。

## 6.5.28 — 2026-11-08

### Fixed
- **6.5.27 漏 bump 两处版本串**：README 横幅与 index.js 头注释停在 6.5.26。
### Added
- `jsql native status` / `refresh` / `verify`（`--json` 结构化输出）。
### Performance
- **结果 BigInt 收尾从通用深递归改成紧凑循环**。此前每个 SQL 结果的 rows
### 测试
- 新增 `test/result-raw.test.js`(23) / `test/native-install.test.js`(7) /
### Issue 收尾
- #45 / #46 / #47 / #48：PR #49 已合并、对应回归测试全绿（3/9/3/4），

## 6.5.27 — 2026-11-08


## 6.5.26 — 2026-11-07

### Fixed
- **`result.raw` 对计算/聚合列全部返回错值（issue #43）**：
### 测试
- 此前 README/doc 没有任何 raw 说明、测试里没有任何 `.raw` 断言 ——
### 已知问题（本版未修）
- `postinstall` 在 Windows 上 EPERM fallback 吞掉 `unlinkSync` 失败，

## 6.5.25 — 2026-11-07


## 6.5.24 — 2026-11-06

### Fixed
- **Rust/WASM/Native 绑定层 int64 精度丢失（issue #38 遗留）**：WASM 与 Native 引擎此前把 `int64` 当 `f64` 编解码，`lib/wasm_client.js` 路径插入 BigInt 会抛 JSON 序列化错误，`> 2^53` 的十进制字符串也会截断。现已与 JS 引擎（6.5.23）行为一致：

## 6.5.23 — 2026-11-06

### Fixed
- **超过 2^53 的 64 位整数精度丢失（issue #38）**：`integer` / `int` / `bigint` 列此前用 `Number(v)` 归一，`> 2^53-1` 的值（number 或十进制字符串）会被静默截断成 53 位浮点；SQL 路径又因字面量解析成 BigInt 而报 1292，两条路径行为不一致且都丢精度。现已支持 BigInt：
### Notes
- 合并 `fix/i38` 时保留 6.5.22 全部修复：`mysqlNum()`（MySQL 字符串→数字强转）与 `bigintExactArith()` 并存；`test` / `test:all` 取测试集并集（含 #38、#39、#40、g4）。

## 6.5.22 — 2026-11-06

### Fixed
- **BETWEEN 数值边界退化成字典序比较（issue #39）**：`BETWEEN '9' AND '100'` 此前按字符串比较，`'9' > '100'` 导致结果为空。现在当列/边界可用数值解析时按数值比较（支持负号、小数、科学计数法），纯文本列仍保持字典序。
### Notes
- issue #38（BigInt 序列化）本次未包含，已在 [6.5.23] 中修复。

## 6.5.21 — 2026-11-05

### Fixed
- **Native 引擎 `add_column` 多行表数据损坏（issue #22）**：`Table::add_column` 用 `Vec::insert` 原地插入导致后续行 `values_start` 未同步，>1 行表添加列后首行之后所有行被静默损坏。现重建 `values` 并重算每个 `values_start`，数据不再损坏。

## 6.5.20 — 2026-11-03

### Fixed

- **Native 引擎显式指定主键插入重复值会静默覆盖索引（数据损坏级）**：此前 `insert({ id: 已存在 })` 会插入重复行并覆盖 `pk_index`，原行被"影子化"（`findById` 再也取不到），且与纯 JS 引擎行为不一致。现在所有插入路径（`add_rows`、批量快/慢路径、磁盘加载）先检查 `pk_index`，冲突抛 `ER_DUP_ENTRY`（MySQL 1062），原生错误码映射回 `JSQL_Error`。新增 16 项双引擎回归用例。

## 6.5.19 — 2026-11-03

### Added

- **jsql 1.0.0 怀旧兼容层**：新增 `jsql-neo/compat/v1`（`compatV1`），`V1Database` 包装 `Database`，将 `createTable` / `dropTable` 变为同步、镜像 `db.<table>` 访问器、`import` 可从行推断 schema 并恢复自增主键、`export` 深拷贝。67 项断言覆盖内存/文件模式、全部 1.0.0 操作符、链式查询、约束与导出/导入往返。

## 6.5.18 — 2026-11-03

### Fixed

- **SQL 引擎正确性（F1–F15）**：`LENGTH`/`OCTET_LENGTH` 返回 UTF-8 字节数、`CHAR_LENGTH` 返回字符数；`CAST(x AS UNSIGNED)` 负数按 2^64 取模；`POWER(x, NULL)` 返回 NULL；`LEFT`/`RIGHT` 非正长度返回 `''`；`LPAD`/`RPAD` 正确循环并截断填充串。
- **破坏性 SQL 守卫**：新增 AST 级 `findDestructiveSQL()`，拦截无 WHERE 的 `DROP` / `TRUNCATE` / `DELETE` / `UPDATE`。
- **B-Tree**：`order < 4` 规范化为 4，修复重复分隔键 / 幽灵条目。
- **PRIMARY KEY 拒绝显式 NULL**，堵住唯一约束绕过路径。
- **错误消息**：`%s` 单遍替换，参数内含 `%s` 不再被吞。
- **WASM 契约**：`getTables()` / `hasTable()` 改为同步（修复 `SHOW TABLES` 报 `tables.map is not a function`）；README 更正为"单一运行时依赖 `@vexify-org/yaggs`"。
- **XQL**：修正 `require('@vexify/xql')` 为内置 `lib/xql`。

## 6.5.17 — 2026-10-31

### Fixed

- **标量函数语义（B1–B6）**：`LENGTH`/`OCTET_LENGTH` 按 UTF-8 字节；`LEFT`/`RIGHT` 非正长度返回 `''`；`LPAD`/`RPAD` 循环填充并精确截断；`POWER`/`POW` 任一参数 NULL 返回 NULL；`CAST(-5 AS UNSIGNED)` = `18446744073709551611`。回归套件扩至 90 项。

## 6.5.16 — 2026-10-31

### Security

- **安全模式默认单语句**：`executeSQL` 默认 `maxStatements=1`，拒绝 `DROP`/`TRUNCATE`/`DELETE`/`UPDATE`（含 `WITH ... DELETE`），除非显式传 `{ allowWrites: true }` 或 `{ safety: false }`。所有语句先解析后执行，`SELECT 1; DROP TABLE` 不再"半执行"。协议服务器（MySQL / mysql2 / sqlite 兼容 / Web 控制台）显式放行写入以保持客户端可用。

### Fixed

- B-Tree 测试在回归用例前调用 `process.exit` 导致其从未执行；修正并新增确定性插入/删除再平衡用例（161 项）。

## 6.5.15 — 2026-10-30

### Fixed

- **关联子查询外层限定引用**（`b.id = a.id`）解析为 NULL：外层回退匹配裸列名。
- **`Database.updateById/updateByIds` 漏做约束校验**，允许 `UPDATE ... SET pk = NULL`；现已校验。
- 新增 v6.5.14 回归套件（60 项，覆盖 C1、H1–H6、M1–M11）。

## 6.5.14 — 2026-10-30

### Fixed

- **C1：B-Tree 惰性删除导致丢索引项**（数据损坏级）——删除前先检查键是否存在再决定是否再平衡，修复唯一/主键约束失效。
- **H1**：PG 未配置认证时默认拒绝，除非 `noAuth: true`。
- **H2**：NeDB `$regex` 非法正则不再匹配全部。
- **H3**：`UPDATE` 中标量/关联子查询按行物化，不再恒为 NULL。
- **H4**：`BETWEEN` 数值比较。
- **H5**：主键隐式 `NOT NULL` 在所有写入路径强制生效（含 `updateById`）。
- **H6**：NULL 条件跳过 B-Tree 快路径。
- **M1–M12**：`%s` 替换顺序、行深拷贝、迁移长度保留、READ_COMMITTED 全量事务快照、XOR 三值逻辑、`REGEXP BINARY`、Web UI XSS 转义、star-nag 状态码、插件 hook 优先级、XQL NULL 传播、Mongo 内部字段剥离、MySQL sequence 修复。

## 6.5.13 — 2026-10-29

### Fixed

- **注册表插件自动加载**：manifest `entry` 为仓库相对路径（如 `plugins/xql/index.js`）时匹配不到入口，现兼容仓库相对 / 根级 / `plugins/` 子目录三种布局。
- **npm 安装下 `jsql plugin` 崩溃**：发布清单补回 `src/`。

## 6.5.12 — 2026-10-29

### Added

- **XQL 集成**：内置 `xql` 插件（`db.use('xql')`），支持等值 hash 索引与范围 range 索引、管道语法（`FROM t |> WHERE … |> LIMIT n`）。API：`db.xql()` / `xqlLoad()` / `xqlRefresh()` / `xqlIndex()` / `xqlTables()` / `xqlCollection()` / `xqlClear()`，写入自动失效。零额外依赖，也可 `jsql plugin install xql`。

## 6.5.11 — 2026-10-28

### Fixed

- **布尔三值逻辑**：`TRUE AND TRUE` / `NULL AND TRUE` / `NULL OR FALSE` 此前全返回 0，现按 SQL 三值真值表求值。
- **CREATE TABLE 重复列名** 现抛 `Duplicate column name`，不再静默丢列。
- **JSON/JSONB 非法值**两引擎均做 `JSON.parse` 校验，抛 `Truncated incorrect object value`。
- **ORDER BY 不存在列** 抛 `no such column`（别名 / 位置序号除外）。
- **超大整数序列化**：BigInt 递归转字符串，修复 `Do not know how to serialize a BigInt`。

## 6.5.10 — 2026-10-28

### Fixed

- **ORDER BY 别名 / 位置序号**（非分组路径）现正确排序。
- **字符串比较与 LIKE 保持一致**（默认 utf8mb4_general_ci 大小写不敏感）；新增 `BINARY expr` 强制大小写敏感。
- **UPDATE ... ORDER BY ... LIMIT** 与 DELETE 对称实现。
- **date ± INTERVAL n UNIT** 语法可解析并正确计算（月末钳制）。

## 6.5.9 — 2026-10-27

### Fixed

- **大表聚合崩溃**：`MIN`/`MAX` 不再用 `Math.min(...arr)` 展开大数组（超 V8 参数上限 RangeError），改循环求值。
- **深 JSON 栈溢出**：`JSON_DEPTH` 改为显式栈迭代。
- Mongo `$min`/`$max`、B-tree、分组、导出等 10 余处大数组 `push(...)` 改为 `for...of`，消除参数上限依赖。

## 6.5.8 — 2026-10-26

### Security / Fixed

- **协议层加固**：Redis/PG 解析长度上限、Mongo wire frame 限长；端口占用通过回调报告，不再崩进程。
- **原生模块下载**：校验 SHA256SUMS、限制重定向深度、跨域重定向不转发代理鉴权；新增 linux x64/arm64 musl 预编译产物。
- **插件安装**：校验插件名与 tar 清单，拒绝路径穿越/链接，改用 `execFileSync` 避免 shell 注入。
- **JS 沙箱**：`mod.js` 与 SQLite UDF 默认运行在受限 vm，需显式 `JSQL_ALLOW_UNSAFE_*` 才开放宿主能力。
- **迁移导出**：`exportToFile` 分页流式写入，避免整表读入内存。
- 修复 MySQL binary resultset NULL bitmap、PG `$n` 参数绑定、MultiServer 跨协议共享引擎等正确性问题。

## 6.5.7 — 2026-10-24

### Fixed

- 移除 star-nag OAuth URL 的 `.php` 后缀（`/start.php` → `/start`，`/result.php` → `/result`）。

## 6.5.6 — 2026-10-24

### Performance

- **Native 主键点查 / 按主键更新从 O(n) 降到 O(1)**：Rust `find_rows` / `update_by_filter` / `remove_by_filter` 遇「自增整型主键 = 整数」走 `pk_index` 哈希；`_findRawById` / `_seqIdByPk` 直接调 `jsqlFindById`。20 万行实测 PK 点查 ×500 **512.6ms → 6ms**、`updateById` ×200 **201.4ms → 7ms**。
- **Native 批量插入改走二进制跨 N-API 路径**：同构批次 20 万行 **700ms → 365ms**、50 万行 **812ms**（与 better-sqlite3 基本持平）；异构批次回退 JSON 路径。
- `_assertNoKeyConflictSync` 不再整表拉入 JS；注册进程 `exit` 钩子，退出前同步 flush，修复 `updateById`/`removeById` 直接退出丢写。

## 6.5.5 — 2026-10-24

### Performance

- **WASM `updateById` 不再整表导出**：只检查 updateData 中实际出现的主键/UNIQUE 列，未触碰则直接返回；10 万行 **590ms → 0.8ms/次**（约 740×），1 万行 13.6ms → 0.10ms。

## 6.5.4 — 2026-10-21

### Changed

- CLI 提示（`jsql star` 与启动 nag）改为短句中英双语；OAuth 回调页文案统一为英文。

## 6.5.3 — 2026-10-21

### Fixed

- **`jsql star` 误报 `undefined` 授权结果**：改为按 state 文件自身状态判定（`done/denied/error` 才终态），CLI 轮询只接受带布尔 `starred` 的 done；`callback.php` 增加幂等，重复请求复用已存结果。

## 6.5.1 — 2026-10-21

### Added

- **单端口四协议**：`jsql serve` 默认启动协议嗅探网关，MySQL / PostgreSQL / MongoDB / Redis 共用一个端口、同一份 `Database`；`--mysql-only` 可退回只服务 MySQL。
- MongoDB `OP_MSG` 支持 kind 1 文档序列（`insertMany`）。
- 新增 `test/multiprotocol.test.js`（14 项，四协议握手 + CLI 启动，不依赖外部驱动）。

### Fixed

- **MongoDB 协议栈完全收不到消息**：消息循环误调全局 `process()`。
- Mongo 调度代码漏 `await` 异步引擎方法（`find`/`insert`/`updateByIds`/`removeByIds`）。
- Mongo 独立模式按 `$db` 取引擎，与多协议网关一致。
- 无主键集合 `_patchRows`/`_removeRows` 改走 `_rowKey` 深度匹配。
- 修复并纳入 CI 原先标记损坏的 `test/mongo-group.test.js`。

## 6.5.0 — 2026-10-19

### Added

- **CLI 启动 star 提示** 与 **`jsql star` 子命令**：star 过即永久静音，其余命令提示（后续 beta.5 取消节流与自动弹浏览器）；配置 `~/.jsqlmr`，`JSQL_NO_STAR_NAG=1` 静音，绝不阻塞命令。

### Docs

- 修正 README 三处与实现不符：单端口四协议尚未实现（当时）、`./wasm` 导入入口不存在、`NativeJSQL` 导出名写错。

## 6.4.9 — 2026-10-19

### Fixed

- **纯 JS 与 Native 对 schema 字段名识别不一致（静默正确性 bug）**：`primary_key` / `auto_increment` 下划线写法在纯 JS 下自增 id 不生成、`findById` 失配且不报错。`lib/table.js` 现同时接受驼峰与下划线。

## 6.4.8 — 2026-10-19

### Performance

- **Native `updateById` / `updateByIds` 从全表扫描降为 O(1)**：冲突检查先算出实际触碰的主键/UNIQUE 列，未触碰则直接返回。20 万行 **246–507ms → 1.52ms**。

## 6.4.7 — 2026-10-19

### Fixed

- **B-Tree 结构损坏：`remove()` 不更新祖先分隔键副本**，可导致重复分隔键、查询错乱/数据丢失。新增 `_fixSeparators` 自顶向下重建分隔键；固定种子回归用例。

## 6.4.6 — 2026-10-19

### Fixed

- B-Tree 模糊测试改为固定种子（`XQL_BTREE_SEED`）并记录失败原因，暴露内部节点键未保持有序（结构损坏）的真实 bug。

## 6.4.5 — 2026-10-19

### Fixed / Docs

- 修正 `native.test.js` 与 `regress-5.1.0.js` 大量漏 `await` 导致的假失败；native 测试挪回默认 `npm test`。
- 文档更正：`js` 引擎不是自动降级而是显式选项；`serve` 当时只实现 MySQL；"四协议"实际为"一个半"。

## 6.4.4 — 2026-10-18

### Performance

- **SQL 执行路径快 2–3 倍**：单表无 JOIN 时跳过逐行 `_prefixRow`；ORDER BY 比较器与 SELECT 投影改为编译期预解析。10 万行 `SELECT COUNT(*)` 41ms → 14ms。
- **过滤谓词编译（`_compileMatcher`）**：点查 13.86ms → 0.96ms（14.4×），范围查 21.84ms → 2.02ms（10.8×），`LIKE` ×300 约 3900ms → 6ms。差分模糊测试 4000 查询零偏差。

### Fixed

- `IN` 列表含 NULL 时整体失效；`NOT IN` 三值逻辑修正。
- 窗口函数默认帧按 SQL 标准实现（`ORDER BY` → 累计 RANGE 帧）。
- `d->>'$.name'` 恒返回 null；`->` / `->>` 支持 JSONPath 与纯键名两种写法。
- 补全 6 个静默返回 null 的标量函数：`ASCII` / `CHAR` / `SPACE` / `FIELD` / `ELT` / `JSON_ARRAY_LENGTH`。
- 救活从未运行过的 `test/extra-coverage.test.js`（68 项）。

## 6.4.0 — 2026-10-17

### Added

- **`ALTER TABLE ... RENAME TO` / `RENAME COLUMN` / `DROP INDEX` 真正生效**（此前静默返回 `ok:true` 但无操作）。
- 插件注册表 CLI（`jsql plugin install`）、Unicode 标识符与 16 进制字面量、`SAVEPOINT` / `ROLLBACK TO` / `RELEASE`、递归 CTE。
- hook 中止语义（`return false` / `throw` 生效）、无主键表 DELETE 按内容匹配、协议嗅探、供应链安全加固（B1–B5）。

### Fixed

- 修复 JSON 路径解析、B-Tree `borrowFromLeft` 父键、ORDER BY NULL、BTree 前缀数字键、BigInt LIMIT、子查询深度限制、UPDATE 安全警告等一批问题。

## 6.3.11 – 6.3.25 — 2026-10-12 ~ 10-13

大批量 bug 修复（P0/P1/P2/P3），主要覆盖：

- 存储 / WAL：WAL 恢复、活引用、`updateById` 约束校验、`truncate` 软删除、文件锁 TOCTOU。
- SQL：位移与一元负号、非数字算术、`SELECT *` 与 JOIN 列处理、ALTER、DDL 缓存、外键 RESTRICT、`UNION` 去重、SELECT 顺序、`STRLEN` 按 UTF-8 字节。
- Redis / PG / Mongo：`WRONGTYPE`、`lrange` 边界、空列表删 key、`delete`/`dropDatabase`、lenenc `0xfe` 8 字节、协议层 path traversal。
- 兼容层：MySQL 连接池、Date 溢出校验、nedb 比较、`escapeValue` 双重转义。
- 性能：`insertMany` 优化。

## 6.3.10 — 2026-10-10

- fix(mongo)：补全 `$group` 聚合 —— 字段级 sum/avg/min/max/first/last
- fix：mysql_server / redis_server / multiserver / tui 资源泄漏
- fix：nedb_compat 错误吞没、`limit=0` 边界
- fix：`mod.js` 路径穿越防护
- fix：MySQL binary 结果集 NULL 行处理、列名 `String()` 包装
- docs：长 README 拆分为模块化 `doc/` 页面；新增 jsql.vexify.top 部署说明

## 6.3.7 – 6.3.9 — 2026-10-10

- 修复 15 个 bug（B-Tree 清理、定时器泄漏、信号处理、`truncate` 软删除、`lrange` 边界、`insertMany` 性能、文件锁 TOCTOU、JOIN 字段冲突等）
- 新增 `DROP INDEX`、递归 CTE（`WITH RECURSIVE`）

## 6.3.6 — 2026-10-05

### Performance

- **WHERE 等值条件下推存储层，主键点查快 420 倍**（P0）：`SELECT * FROM t WHERE id = 12345` 88ms → 0.21ms；SELECT / UPDATE / DELETE 三条路径全部优化。仅等值、AND 链下推；OR/范围/IN/函数/子查询保持原样。

### Fixed

- **无主键表批量删除删错行**（数据损坏级）
- **UPDATE 改主键/唯一列不校验冲突**
- **`+` 静默做字符串拼接** → 修正为 MySQL/SQLite 算术语义
- **聚合函数无法参与算术**（如 `SELECT SUM(sal)/COUNT(*)`）
- `require('jsql-neo')` 真实安装时 `updateById` 约束异常漏 `await`

## 6.3.5 — 2026-10-05

- 核心稳定性修复（真实 Linux 环境压测发现）
- 多协议服务器稳定性改进

## 更早版本

详见完整变更日志 [../CHANGELOG.md](../CHANGELOG.md)。
