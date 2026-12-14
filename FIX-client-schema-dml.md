# audit16 · 客户端矩阵 SQL DML 静默失效（WASM / Native）

**级别：P1（静默数据错误）** · 基线 `05791b8` · by iwp6481, vexify

## 现象（05791b8 原样输出）

用对象简写 schema 建表后，走 SQL 层改数据：

```js
const { JSQL } = require('./lib/wasm_client');
const db = new JSQL({ modules: false }); await db.start();
await db.createTable('t', { id: 'integer primary key auto_increment', v: 'integer', email: 'string unique' });
await db.insert('t', [{ v: 10, email: 'a' }, { v: 20, email: 'b' }]);

await db.query('UPDATE t SET v=99 WHERE id=1');   // → affectedRows: 1
await db.query('DELETE FROM t WHERE id=2');       // → affectedRows: 1
```

```
update affected 1 rows [{"id":1,"v":10,...},{"id":2,"v":20,...}]   // 没改
delete affected 1 rows [{"id":1,"v":10,...},{"id":2,"v":20,...}]   // 没删
dup unique insert: accepted                                        // 唯一约束失效
```

Native 客户端（`lib/native_client`）同形同输出；WASM 与 Native 一起静默丢写。
`UPDATE`/`DELETE` 的 `affectedRows` 都是 1，调用方完全拿不到失败信号。

## 根因

两个客户端 `createTable()` 只在 schema 是**字符串**时做归一化：

```js
this._schemas[name] = typeof schema === 'string' ? mapNativeSchema(schema) : schema;
```

传入对象 `{ id: 'integer primary key auto_increment' }` 时原样存放，列定义仍是
字符串。`lib/sql.js` 的 UPDATE / DELETE 分支用

```js
const pkCols = Object.keys(schema).filter(k => schema[k].primaryKey);
```

取主键列——`schema['id']` 是字符串，`.primaryKey` 是 undefined，`pkCols` 为空，
于是把**整行对象**当 id：

```js
const id = pkCols.length === 0 || pkCols.length > 1 ? targetRow : this._rowPkId(...);
await this.engine.updateById(targetPhys, id, data);   // id = { id:1, v:10, ... }
```

存储层把非数字 id 当无效行号 / 无效引用，整次写入被丢弃，计数却已经 `count++`。
同理 `schema[col].unique` / `.required` / `.default` 等标记全部读不到，约束层
（`sql.js` 的 UNIQUE 检查）也一起失效。

## 修复

`lib/wasm_client.js` / `lib/native_client.js` 新增 `normalizeClientSchema()`，
`createTable()` 与 `addColumn()` 一律把用户 schema 归一成列定义对象再存
`_schemas`（类型保持 JS 侧口径 `integer/string/...`，避免影响归一化缓存）：

- 字符串列定义 → `parseShorthandSchema()` 展开 `primaryKey/autoIncrement/required/unique/default`；
- 对象列定义 → 统一 `type` 小写、`primary_key/auto_increment` → `primaryKey/autoIncrement`；
- 下划线写法、简写字符串、对象混写现在等价。

## 修复后（同一脚本）

```
update affected 1 rows [{"id":1,"v":99,...},{"id":2,"v":20,...}]
delete affected 1 rows [{"id":1,"v":99,...}]
dup unique insert err 1062
dup pk insert err 1062
```

Native 端同样 6/6 通过。回归用例 `test/audit16-client-schema-dml.test.js`
（12 断言，WASM + Native 各 6）。

## dedup

- audit15/DEDUP 中无同名条目；audit14 曾修 `addColumn` 的 `nullable` 回填，但未触及
  `_schemas` 存对象 schema 的归一化本身。
- A-06（P1，`CONSTRAINT uq_y UNIQUE KEY (y)` 被 `lib/sql.js` 跳过）是**纯 JS 引擎**
  表级 UNIQUE KEY 解析缺失，与本次客户端 schema 归一化不同路径，不重复。

## 影响面

- `db.query('UPDATE/DELETE ...')` 在 WASM / Native 客户端上此前不可用（静默 no-op）；
- 任何用对象简写 schema 建表的客户端表，UNIQUE / NOT NULL / DEFAULT 在 SQL 写路径上
  均可能被跳过；
- Native 单进程差分里「与 node:sqlite 不一致的那一条」很可能就是本类写入不落盘。
