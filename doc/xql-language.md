# XQL 语言参考

> 对应版本 **v6.10.5**。

XQL（eXtend Query Language）是随 JSQL-neo 仓库 vendored 的进程内查询小工具（`lib/xql`），用来直接查询内存中的「对象数组」。它不是 JSQL-neo 自带 SQL 引擎的方言，语法与语义也不与其兼容；没有持久化、事务、网络协议或写操作。

## 入口 API

```js
const { xql, Collection } = require('jsql-neo/lib/xql');
```

| 调用形式 | 说明 |
| --- | --- |
| `xql(sql)` | 按 `FROM` 的集合名从全局注册表取数据 |
| `xql(sql, tables)` | `tables` 为 `{ 集合名: 行数组 }` |
| `xql(sql, rows)` | `rows` 数组直接作为数据源，集合名仅作占位 |
| `xql(sql, collection)` | 传入 `Collection` 实例 |
| `xql(sql, scope?, opts?)` | 第三参数支持 `{ copy: true }` |

```js
const rows = [{ name: 'alice', age: 30 }, { name: 'bob', age: 20 }];
xql('SELECT name FROM users WHERE age > 20', { users: rows });
xql('SELECT name FROM users WHERE age > 20', rows);      // 直接给数组
xql('FROM users', { users: rows }, { copy: true });      // 结果逐行浅拷贝
xql('FROM users', { users: rows, copy: true });          // copy 也可写在第二参数
```

`opts.copy` 只对**无投影**的结果（`SELECT *` 或只有 `FROM`）生效，此时默认返回内部行引用，`copy: true` 时对每行做一次 `{ ...row }` 浅拷贝。有投影时每次都会生成新对象。

`Collection` 与全局辅助方法：

| 成员 | 说明 |
| --- | --- |
| `new Collection(name, rows)` | 创建集合，`rows` 非数组时按空数组处理 |
| `.query(sql, opts?)` | 以自身为数据源；`FROM` 的集合名必须等于 `name`，否则抛错 |
| `.index(field, type?)` | 建索引；`type` 为 `'hash'` 或 `'range'`，缺省按首行字段类型猜（数字用 range，其余 hash） |
| `.indexFields()` / `.dropIndexes()` / `.reindex()` | 查看、删除、重建索引 |
| `.insert(...docs)` / `.clear()` / `.size` | 追加行、清空、行数 |

`xql.load(name, rows)`、`xql.collection(name)`、`xql.index(nameOrColl, field, type)` 分别用于全局注册、获取与建索引。另有 `xql.parse`、`xql.compile`、`xql.clearCache()`、`xql.cacheSize()`、`xql.fromJSQL(db, table, opts)`（只读适配器）与 `xql.version`（内部版本号 `0.3.1`）。

编译缓存按查询文本缓存（上限 500 条，满后整体清空）；缓存键同时包含是否使用索引、索引 `Map` 的身份和 `copy` 标志，因此同名集合重新加载或重建索引不会误用旧的编译闭包。

## 词法

| 类别 | 规则 |
| --- | --- |
| 标识符 | 首字符 `[A-Za-z_$@]`，后续 `[A-Za-z0-9_$@]`；大小写敏感，字段按下标精确读取 |
| 引用标识符 | 反引号：`` `order` ``，可容纳关键字或特殊字符 |
| 关键字 | 大小写不敏感（`select` 等价 `SELECT`） |
| 字符串 | 单引号或双引号；支持 `\n \t \r \0` 转义，其余 `\x` 视为字符 `x` |
| 数字 | 十进制、小数、前导小数点、科学计数法（`1e3`）；支持前置负号 |
| 其他字面量 | `NULL`、`TRUE`、`FALSE` |
| 注释 | `--` 或 `//` 到行尾；不支持块注释 |
| 路径/下标 | `a.b.c` 访问嵌套字段，`a[0]` 访问数组元素 |

注意：双引号是**字符串**而不是标识符（`SELECT "name"` 返回常量 `"name"`）；`?`、`:name`、`;` 都不是合法字符，会直接报词法错误。

## 语句结构

支持两种写法，解析为同一棵 AST：

```sql
SELECT name, age FROM users WHERE age > 18 ORDER BY name LIMIT 10

FROM users |> WHERE age > 18 |> SELECT name |> ORDER BY name |> LIMIT 10
```

管道式中首个 `WHERE` 可省略 `|>`，后续每段必须以 `|>` 开头。重复的 `WHERE` 会用 `AND` 串联；`SELECT`、`ORDER BY`、`LIMIT` 各只能出现一次（重复会抛错）。

| 子句 | 行为 |
| --- | --- |
| `SELECT expr [AS alias], ...` | 别名可写 `AS ident`，也可省略 `AS` 直接跟标识符；`SELECT *` 返回整行 |
| `FROM 集合名` | 只允许一个数据源，不支持表别名 |
| `WHERE 表达式` | 见下节布尔规则 |
| `ORDER BY expr [ASC|DESC], ...` | 多排序键，默认 `ASC`；按表达式排序，不解析 SELECT 别名 |
| `LIMIT n` | 只接受数字字面量 |
| `OFFSET n` / `SKIP n` | 只接受数字字面量；可单独使用 |

管道各段的执行顺序是固定的：**WHERE → ORDER BY → SELECT → LIMIT/OFFSET**，与书写顺序无关。例如 `FROM t |> LIMIT 1 |> WHERE v = 7` 仍会先过滤再截断。

经典写法的子句顺序也是固定的：`SELECT → FROM → WHERE → ORDER BY → LIMIT → OFFSET/SKIP`；把 `SKIP` 写在 `LIMIT` 之前会因「多余内容」报错。

`SELECT *` 不能与其它列或聚合混用：一旦出现 `*`，其余投影项会被静默忽略，直接返回原始行。

## 表达式与运算符

优先级从低到高：`OR` < `AND` < `NOT` < 比较 < `+ -` < `* / %` < 一元负号 < 路径/下标。可用括号显式分组。

| 运算符 | 说明 |
| --- | --- |
| `=`, `==` | 严格相等 `===`，不做类型转换；任一操作数为 `null`/`undefined` → `NULL` |
| `!=`, `<>` | 严格不等 `!==`；`null` → `NULL` |
| `<`, `>`, `<=`, `>=` | JS 关系比较；存在 `null` → `NULL` |
| `AND`, `OR` | 逻辑与/或，结果转为布尔 |
| `NOT` | 三值逻辑：`true→false`、`false→true`、`NULL→NULL`（WHERE 中当假） |
| `+ - * / %` | 算术；任一操作数为 `null` → `NULL`；除数为 0 时 `/`、`%` 返回 `NULL` |
| `IN (v1, v2, ...)` | 严格相等匹配；左侧为 `null` → `NULL` |
| `NOT IN (...)` | `IN` 的取反；列表含 `NULL` 时结果为 `UNKNOWN`（当假） |
| `BETWEEN a AND b` | 闭区间；任一操作数为 `null` → `NULL` |
| `LIKE 'pat'` | 大小写不敏感的正则匹配，`%` 任意串、`_` 单字符；值非字符串 → `NULL` |
| `IS NULL` / `IS NOT NULL` | 同时判断 `null` 与 `undefined`（缺失字段） |
| `-expr` | 一元负号；`null` → `NULL` |

类型与布尔规则：

- 相等类比较是严格比较，`1 = '1'` 为假；关系比较在混合类型时沿用 JS 的隐式转换。
- `WHERE` 只把**布尔 `true`** 视为通过；数字 `1` 等真值不会通过。
- `LIKE` 只有 `%`、`_` 是通配符，其余正则元字符会被转义；模式也可以是表达式。
- 没有 `IS TRUE`、`IS DISTINCT FROM`，也没有 `||` 字符串拼接（请用 `CONCAT`）。

## 内置函数

函数名大小写不敏感，未知名会抛错。除 `COALESCE` 外，任一实参为 `null` 时结果为 `NULL`。

| 函数 | 说明 |
| --- | --- |
| `UPPER(x)` / `LOWER(x)` | 转大写 / 小写 |
| `LENGTH(x)` | 字符串长度 |
| `TRIM(x)` | 去除首尾空白 |
| `ABS(x)` / `FLOOR(x)` / `CEIL(x)` / `SQRT(x)` | 数学函数 |
| `ROUND(x[, digits])` | 四舍五入，`digits` 缺省为 0 |
| `COALESCE(a, b, ...)` | 返回第一个非 `null` 值，全部为 `null` 时返回 `null` |
| `CONCAT(a, b, ...)` | 依次字符串化并拼接 |
| `SUBSTR(s, start[, len])` | 从 1 开始计数；`SUBSTRING` 为同义名 |

## 聚合

支持 `COUNT`、`SUM`、`AVG`、`MIN`、`MAX`，但**只能出现在 SELECT 投影中**，在 `WHERE` 等其它位置会抛错。

```js
xql('SELECT COUNT(*) AS c, SUM(age) AS total, AVG(age) AS avg FROM t', { t });
```

| 聚合 | 行为 |
| --- | --- |
| `COUNT(*)` | 统计行数，空集合为 `0` |
| `COUNT(expr)` | 统计非 `null` 值 |
| `SUM(expr)` | 忽略 `null`；无有效值时为 `null` |
| `AVG(expr)` | 忽略 `null`；无有效值时为 `null` |
| `MIN(expr)` / `MAX(expr)` | 忽略 `null`；无有效值时为 `null` |

没有 `GROUP BY`，聚合始终作用于 `WHERE` 过滤后的**整个结果集**。若投影全部是聚合，返回单行；一旦混入普通列（如 `SELECT name, COUNT(*)`），不会分组，而是为每一行输出一条记录，其中聚合值是该结果集上的全局值——这与标准 SQL 不同。

## 索引与缓存

索引只负责缩小候选行，最终判定仍由完整谓词执行，因此有无索引的结果一致，输出也保持原始行序。只有 `字段 比较符 字面量` 形式的顶层 `AND` 合取项可能命中索引；哈希索引适用于等值，范围索引适用于等值与范围比较，候选过多时会退回全表扫描。`Collection` 在 `insert` 或行数变化后会自动重建索引，直接原地修改字段值后需手动调用 `reindex()`。

## 错误行为

| 场景 | 结果 |
| --- | --- |
| 首参数不是字符串 | 抛错 |
| 查询为空或只有空白 | 抛错 |
| 字符串 / 反引号未闭合 | 抛错，带位置 |
| 非法数字（如 `1.2.3`） | 抛错，带位置 |
| 无法识别的字符（`;`、`?`、`:` 等） | 抛错，带位置 |
| 语法错误、语句后有多余内容 | 抛错，带位置与当前 token |
| 管道中重复 `SELECT` / `ORDER BY` / `LIMIT` | 抛错 |
| 未知函数 | 编译期抛错 |
| 聚合出现在非 SELECT 投影 | 抛错 |
| 集合未加载，或 scope 中没有该集合 | 抛错 |
| `Collection.query` 的 `FROM` 与集合名不符 | 抛错 |

未知字段**不会**报错：路径求值为 `undefined`，在 `WHERE` 中视为假，在投影中产生值为 `undefined` 的键。由于不支持参数占位符，也不存在「重复参数」这类错误。

## 与 SQL 的差异 / 限制

| 不支持 | 说明 |
| --- | --- |
| `GROUP BY` / `HAVING` | 词法层虽有对应关键字，但解析器不接受 |
| `DISTINCT` | 同上，`SELECT DISTINCT` 会报解析错误 |
| `JOIN` / 子查询 / `UNION` | 均不支持，`FROM` 只能是单个集合 |
| 写操作与 DDL | `INSERT`、`UPDATE`、`DELETE`、`CREATE` 等都不支持 |
| 参数占位符 | 不支持 `?` 或 `:name` |
| 多语句 / 分号 | 不支持，末尾分号即报错 |
| 其它 SQL 构造 | `CASE`、`CAST`、`EXISTS`、窗口函数、`FROM` 别名等均未实现 |

其它语义差异：双引号是字符串而非标识符；标识符大小写敏感；`LIKE` 默认大小写不敏感；`ORDER BY` 中 `NULL` 升序排在最前、降序排在最后，数字/布尔按数值比较，其余值按字符串比较；聚合与普通列混用不会分组；管道阶段按固定顺序执行；`LIMIT`/`OFFSET` 接受负数时不报错，会沿用 `Array#slice` 的行为。
