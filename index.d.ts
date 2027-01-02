/**
 * JSQL-NEO — Rust-powered embedded database (Native / WASM / Pure JS)
 * with a MySQL-compatible server mode.
 */

declare namespace JSQLNeo {
  export type FieldType =
    | 'string' | 'text' | 'varchar'
    | 'integer' | 'int' | 'bigint'
    | 'float' | 'double' | 'number'
    | 'boolean'
    | 'date' | 'datetime' | 'timestamp'
    | 'object' | 'json' | 'array'
    | 'vector'
    | 'any' | 'binary';

  export interface FieldDef {
    type: FieldType;
    primaryKey?: boolean;
    autoIncrement?: boolean;
    unique?: boolean;
    required?: boolean;
    nullable?: boolean;
    length?: number;
    maxLength?: number;
    min?: number;
    max?: number;
    /** 向量列维度（`type === 'vector'` 时必填），兼容 dimension / dim 别名。 */
    vectorDim?: number;
    dimension?: number;
    dim?: number;
    default?: unknown;
    check?: string;
    ref?: string;
    computed?: boolean;
  }

  export type Schema = Record<string, FieldDef>;

  export interface Row {
    id: number | string;
    fields?: Record<string, unknown>;
    created_at?: string;
    updated_at?: string;
    [key: string]: unknown;
  }

  export interface FindOptions {
    limit?: number;
    offset?: number;
    /** 排序字段（或字段名数组），方向由 `order` 给出 */
    orderBy?: string | string[];
    /** 配合 `orderBy`：'asc' | 'desc' */
    order?: 'asc' | 'desc';
    /** nedb 风格排序：{ 字段: 1 | -1 } */
    sort?: Record<string, 1 | -1>;
  }

  /** nedb 风格删除选项：`multi: true` 删除全部匹配，缺省只删首条 */
  export interface RemoveOptions {
    multi?: boolean;
  }

  export interface JSQLOptions {
    dataDir?: string;
    flushThreshold?: number;
    modules?: boolean;
    persistence?: boolean;
    dbName?: string;
  }

  export type JSQLHook =
    | 'beforeInsert' | 'afterInsert'
    | 'beforeUpdate' | 'afterUpdate'
    | 'beforeDelete' | 'afterDelete'
    | 'beforeFind' | 'afterFind'
    | 'beforeCreateTable' | 'afterCreateTable'
    | 'beforeDropTable' | 'afterDropTable'
    | 'beforeFlush' | 'afterFlush'
    | 'beforeCount' | 'afterCount'
    | 'onStart' | 'onStop';

  export interface JSQLPlugin {
    name?: string;
    install?(db: JSQL, ctx: PluginContext): void;
    onEvent?(event: string, data: unknown): void;
    hooks?: Partial<Record<JSQLHook, (...args: any[]) => unknown>>;
  }

  export interface PluginContext {
    name: string;
    engine: JSQL;
    plugin: JSQLPlugin;
    on(hook: JSQLHook, fn: (...args: any[]) => unknown): JSQL;
    onEvent(fn: (event: string, data: unknown) => void): JSQL;
    emit(eventName: string, data: unknown): void;
    tables(): string[];
    hasTable(name: string): boolean;
    getTableSchema(name: string): Schema | null;
  }

  export class JSQL {
    constructor(opts?: JSQLOptions | string);
    use(plugin: JSQLPlugin | string | ((db: JSQL) => void), opts?: Record<string, unknown>): this;
    on(event: JSQLHook, fn: (...args: any[]) => unknown): this;
    onEvent(fn: (event: string, data: unknown) => void): this;
    /** 广播事件给已注册的事件监听器 */
    emit(eventName: string, data?: unknown): this;
    /** 主动触发一个钩子（含插件自定义钩子） */
    runHook(hookName: string, ...args: any[]): unknown;
    /** 取插件对外暴露的 API（由 plugin.api 声明） */
    plugin(name: string): unknown;
    start(): Promise<void>;
    stop(): Promise<void>;
    flush(): Promise<void>;
    createTable(name: string, schema: Schema): Promise<unknown>;
    addColumn(table: string, name: string, def: string | FieldDef): Promise<unknown>;
    dropTable(name: string): Promise<unknown>;
    insert(table: string, data: Record<string, unknown> | Record<string, unknown>[]): Promise<unknown>;
    insertMany(table: string, data: Record<string, unknown>[]): Promise<unknown>;
    /** 列投影插入：columns 为 { 列名: 数组 | TypedArray | { offsets, data } }。 */
    insertColumns(table: string, columns: Record<string, unknown>, opts?: Record<string, unknown>): Promise<unknown>;
    findById(table: string, id: number | string | bigint): Promise<Row | null>;
    findByIds(table: string, ids: Array<number | string>): Promise<Row[] | null>;
    find(table: string, filter?: Record<string, unknown>, opts?: FindOptions): Promise<Row[]>;
    count(table: string): Promise<number>;
    /** HTTP 客户端：枚举数据目录下的数据库（对应 GET /api/databases）。 */
    listDatabases(): Promise<Array<{ name: string; tables: number }>>;
    /** HTTP 客户端：枚举指定库的表（对应 GET /api/tables）。 */
    listTables(db?: string): Promise<{ tables: Array<{ name: string; count: number }> }>;
    updateById(table: string, id: number | string, data: Record<string, unknown>): Promise<WriteResult>;
    updateByIds(table: string, entries: Array<[number | string, Record<string, unknown>]>): Promise<unknown>;
    removeById(table: string, id: number | string): Promise<WriteResult>;
    removeByIds(table: string, ids: Array<number | string>): Promise<unknown>;
    /** 按过滤条件批量更新，返回更新行数 */
    update(table: string, filter: Record<string, unknown>, updates: Record<string, unknown>): Promise<number>;
    /** 按过滤条件批量删除，返回 { ok, count } */
    removeWhere(table: string, filter: Record<string, unknown>): Promise<{ ok: boolean; count: number }>;
    /** 按条件硬删除（nedb 语义）：`options.multi` 缺省只删首条，`multi: true` 删全部匹配，返回 { ok, count } */
    remove(table: string, filter: Record<string, unknown>, options?: RemoveOptions): Promise<{ ok: boolean; count: number }>;
    /** 按条件软删除（标记 `_deleted`）：默认 find/count 不可见，可经表级 restore 恢复，返回 { ok, count } */
    softDelete(table: string, filter: Record<string, unknown>, options?: RemoveOptions): Promise<{ ok: boolean; count: number }>;
    /** 清空整表，返回删除行数 */
    truncate(table: string): Promise<number>;
    /** 重命名表 */
    renameTable(oldName: string, newName: string): Promise<boolean>;
    /** 表级概览统计 */
    stats(): Promise<{ tables: number; totalRows: number; tableStats: Record<string, unknown>; engine: string }>;
    /** 事务入口别名（等价 beginTransaction） */
    begin(): Promise<unknown>;
    /** 事务入口别名（等价 beginTx） */
    beginTransaction(): Promise<unknown>;
    /** 事务入口别名（返回事务 id） */
    beginTx(): Promise<unknown>;
    /** 提交当前事务 */
    commit(): Promise<unknown>;
    /** 提交指定事务 */
    commitTx(txId?: number | string): Promise<boolean>;
    /** 回滚当前事务 */
    rollback(): Promise<unknown>;
    /** 回滚指定事务 */
    rollbackTx(txId?: number | string): Promise<boolean>;
    /** 调度一次缓冲刷写（WASM 引擎为 no-op，纯 JS / 磁盘引擎落地为后台刷盘） */
    scheduleFlush(): void;
    /** 保存点（仅 Database 引擎真正支持；wasm/native 调用会抛 ER_NOT_SUPPORTED） */
    savepoint(name: string): void;
    rollbackTo(name: string): void;
    releaseSavepoint(name: string): void;
    listSavepoints(): string[];

    /** S12-06：列式聚合（SUM/AVG/MIN/MAX/COUNT），各引擎对称暴露。 */
    aggregate(table: string, op: string, field: string): Promise<any>;
    /** S12-07：会话内索引定义登记（能力对齐，不承诺索引加速）。 */
    createIndex(table: string, columns: string | string[], opts?: { unique?: boolean; name?: string }): Promise<{ table: string; columns: string[]; name: string }>;
    dropIndex(table: string, name: string): Promise<{ dropped: boolean }>;

    /** S12-14：事务状态自省。 */
    inTransaction(): boolean;
    hasActiveTx(): boolean;
    getTransactionState(): { active: boolean; readOnly: boolean; failed: boolean; isolation: string | null; lastError: string | null; savepoints: string[] };
    hasTable(name: string): Promise<boolean>;
    getTables(): Promise<string[]>;
    getTableSchema(name: string): Promise<Schema | null>;
    /**
     * 直接执行原生 SQL（本实例即充当 engine）。
     * @example await db.query("SELECT * FROM users WHERE age > ?", [21])
     * @returns 单条语句返回单个结果对象（含 columns/rows），多条返回数组。
     */
    query(sql: string, paramsOrOpts?: unknown[] | Record<string, unknown>, opts?: Record<string, unknown>): Promise<any>;
    exists(table: string, filter?: Record<string, unknown>): Promise<boolean>;
    prepare(sql: string): PreparedStatement;
    /** 会话内登记索引定义（WASM memory 引擎无实际索引结构，仅记录定义）。 */
    createIndex(table: string, columns: string | string[], opts?: Record<string, unknown>): Promise<unknown>;
    /** 删除 createIndex 登记的会话内索引定义。 */
    dropIndex(table: string, name: string): Promise<unknown>;
    /** 按主键批量取行，返回未做 schema 还原的原始行。 */
    findByIdsRaw(table: string, ids: Array<number | string>): Row[];
    /** 历次 flush 失败的坏行记录（不回写 buffer）。 */
    lastFlushErrors(): unknown[];
    /** 向量检索（v6.12）：按 `column` 到 `query` 的距离升序返回命中行。 */
    vectorSearch(tableName: string, column: string, query: string | number[], options?: { k?: number; metric?: 'cosine' | 'l2' | 'inner'; filter?: Record<string, unknown> }): Promise<Array<{ row: Record<string, unknown>; distance: number }>>;

    // ── xql 插件（db.use('xql') 后可用）─────────────────────
    /** 用 XQL 查询（自动加载源表）。opts.table 可显式指定数据源。 */
    xql(sql: string, opts?: { table?: string }): Promise<Row[]>;
    /** 显式加载一张表成 XQL 集合 */
    xqlLoad(table: string): Promise<unknown>;
    /** 强制重建某表的 XQL 集合 */
    xqlRefresh(table: string): Promise<unknown>;
    /** 运行时建索引（type 缺省按字段类型猜，'range' 为有序索引） */
    xqlIndex(table: string, field: string, type?: 'hash' | 'range'): this;
    /** 已加载的 XQL 集合名 */
    xqlTables(): string[];
    /** 取某表的 XQL 集合（未加载返回 null） */
    xqlCollection(table: string): unknown | null;
    /** 清缓存（不传清全部） */
    xqlClear(table?: string): this;
  }

  export interface PreparedStatement {
    sql: string;
    all(...params: unknown[]): Promise<any>;
    get(...params: unknown[]): Promise<Record<string, unknown> | null>;
    run(...params: unknown[]): Promise<any>;
  }

  export class NativeJSQL extends JSQL {
    /** #126：Rust 侧列式聚合，返回 SUM/AVG/MIN/MAX 的 JSON 数值（旧二进制返回 null）。 */
    aggregate(table: string, op: 'SUM' | 'AVG' | 'MIN' | 'MAX' | 'COUNT', field: string): Promise<number | null>;
  }

  export interface MysqlServerOptions {
    port?: number;
    host?: string;
    dataDir?: string;
    defaultDatabase?: string;
    noAuth?: boolean;
    auth?: Record<string, string>;
    /** 单用户认证用户名（与 auth 二选一） */
    user?: string;
    /** 单用户认证密码（与 auth 二选一） */
    password?: string;
    allowComments?: boolean;
    safety?: boolean;
    maxConnections?: number;
    handshakeTimeout?: number;
    maxAuthFails?: number;
    /** 空闲连接超时 ms（默认 300000） */
    idleTimeout?: number;
    /** 单包最大字节数（默认 1 MiB） */
    maxPacketSize?: number;
  }

  export class MysqlServer {
    constructor(options?: MysqlServerOptions);
    listen(cb?: (err?: Error) => void): this;
    close(cb?: () => void): void;
    readonly address: { port: number; address: string; family: string } | null;
    listDatabases(): Promise<string[]>;
    createDatabase(name: string, opts?: { ifNotExists?: boolean }): Promise<void>;
    dropDatabase(name: string, opts?: { ifExists?: boolean }): Promise<void>;
  }

  export function createMysqlServer(options?: MysqlServerOptions): MysqlServer;

  export interface RedisServerOptions {
    port?: number;
    host?: string;
    password?: string | null;
    dataDir?: string | null;
    onQuery?: (cmd: string, args: string[]) => void;
    /** 多用户认证映射（用户名 → 密码 / 凭据对象） */
    auth?: Record<string, unknown>;
    /** 跳过认证（默认 false） */
    noAuth?: boolean;
    /** 逻辑库数量（默认 16，1–1024） */
    databases?: number;
    /** 单条命令缓冲区最大字节数（默认 64 MiB） */
    maxBufferSize?: number;
    /** 单条 bulk 字符串最大长度（默认 64 MiB） */
    maxBulkLength?: number;
    /** 单条 multi-bulk 元素数上限（默认 1024） */
    maxMultiBulkLength?: number;
  }

  export class RedisServer {
    constructor(options?: RedisServerOptions);
    listen(): this;
    stop(): void;
    execute(cmd: string, args: string[]): string | number | string[] | null | 'OK' | 'PONG';
    /** RDB 快照文件路径（纯内存模式返回 null）。 */
    snapshotPath(): string | null;
    readonly address: { port: number; address: string; family: string } | null;
  }

  export function createRedisServer(options?: RedisServerOptions): RedisServer;

  export interface WebUIOptions {
    port?: number;
    host?: string;
    dataDir?: string;
    readonly?: boolean;
    /** Require this Bearer token for /api/* (falls back to env JSQL_AUTH_TOKEN). */
    authToken?: string | null;
    /** Allow anonymous access (local development only). */
    noAuth?: boolean;
    /** CORS Allow-Origin to echo on every response. */
    allowOrigin?: string | null;
    /** Request body size limit in bytes (default 2 MB). */
    maxBody?: number;
  }

  export class WebUI {
    constructor(options?: WebUIOptions);
    start(): Promise<number>;
    stop(): Promise<void>;
    listDatabases(): { name: string; tables: number }[];
    /** 打开（或复用缓存的）指定数据库实例 */
    db(name: string): Promise<unknown>;
    /** 返回指定数据库在 dataDir 下的文件/目录路径 */
    dbPath(name: string): string;
    /** 列出给定引擎实例的用户表及行数 */
    tableList(db: unknown): { name: string; count: number }[];
    /** HTTP 请求入口（静态文件 + /api/* 处理器） */
    handle(req: import('http').IncomingMessage, res: import('http').ServerResponse): Promise<void>;
  }

  export interface MigrateResult {
    created?: string[];
    inserted?: number;
    errors?: { line?: number; error: string }[];
  }

  export interface MigrateTools {
    normalizeSchema(schema: Record<string, unknown>): Record<string, unknown>;
    parseCSV(text: string): string[][];
    /** 惰性逐行解析 CSV，返回行数组生成器 */
    parseCSVStream(text: string, opts?: Record<string, unknown>): Generator<string[][], void, unknown>;
    toCSV(rows: Record<string, unknown>[], columns?: string[]): string;
    /** 把单行记录序列化为 CSV 文本片段 */
    csvLine(row: Record<string, unknown> | unknown[], columns: string[]): string;
    /** 分页遍历整表，逐批回调行，返回写入/遍历总行数 */
    iterateTable(engine: unknown, table: string, opts?: { chunkSize?: number; maxRows?: number }, onRows?: (rows: Record<string, unknown>[]) => void | Promise<void>): Promise<number>;
    /** 异步：返回 Promise，调用方必须 await。 */
    exportTableToJSON(db: unknown, table: string): Promise<{ table: string; schema: unknown; rows: unknown[] }>;
    /** 异步：返回 Promise，调用方必须 await。 */
    exportAllToJSON(db: unknown): Promise<Record<string, unknown>>;
    importFromJSON(db: unknown, data: Record<string, unknown>): Promise<MigrateResult>;
    /** 异步：返回 Promise，调用方必须 await。 */
    exportTableToCSV(db: unknown, table: string): Promise<string>;
    importFromCSV(db: unknown, table: string, csv: string, opts?: { schema?: unknown }): Promise<MigrateResult>;
    importDump(db: unknown, sql: string, opts?: { strict?: boolean }): Promise<MigrateResult>;
    importDumpFile(db: unknown, file: string, opts?: { strict?: boolean }): Promise<MigrateResult>;
    exportToFile(db: unknown, table: string, outFile: string): Promise<number>;
  }

  export const migrate: MigrateTools;
  /** 异步：返回 Promise，调用方必须 await。 */
  export function exportTableToJSON(db: unknown, table: string): Promise<{ table: string; schema: unknown; rows: unknown[] }>;
  /** 异步：返回 Promise，调用方必须 await。 */
  export function exportAllToJSON(db: unknown): Promise<Record<string, unknown>>;
  export function importFromJSON(db: unknown, data: Record<string, unknown>): Promise<MigrateResult>;
  /** 异步：返回 Promise，调用方必须 await。 */
  export function exportTableToCSV(db: unknown, table: string): Promise<string>;
  export function importFromCSV(db: unknown, table: string, csv: string, opts?: { schema?: unknown }): Promise<MigrateResult>;
  export function importDump(db: unknown, sql: string, opts?: { strict?: boolean }): Promise<MigrateResult>;
  export function importDumpFile(db: unknown, file: string, opts?: { strict?: boolean }): Promise<MigrateResult>;
  export function exportToFile(db: unknown, table: string, outFile: string): Promise<number>;

  export interface ConnectionOptions {
    host?: string;
    port?: number;
    user?: string;
    password?: string;
    database?: string;
  }

  export interface ConnectionResult {
    insertId: number | null;
    affectedRows: number;
    rows: unknown[];
    fields?: unknown[];
  }

  /** 单行写操作（updateById / removeById）的结果对象，形状与纯 JS / WASM 引擎一致。 */
  export interface WriteResult {
    ok: boolean;
    count?: number;
    error?: string;
  }

  export class Connection {
    constructor(options?: ConnectionOptions);
    connect(cb?: (err?: Error) => void): void;
    query(sql: string, params?: unknown[], cb?: (err: Error | null, result: ConnectionResult) => void): void;
    execute(sql: string, params?: unknown[], cb?: (err: Error | null, result: ConnectionResult) => void): void;
    beginTransaction(cb?: (err?: Error) => void): void;
    commit(cb?: (err?: Error) => void): void;
    rollback(cb?: (err?: Error) => void): void;
    end(): void;
    format(sql: string, params?: unknown[]): string;
    escape(value: unknown): string;
    escapeId(value: string): string;
  }

  export class Pool {
    constructor(options?: ConnectionOptions & { max?: number });
    query(sql: string, params?: unknown[], cb?: (err: Error | null, result: ConnectionResult) => void): void;
    getConnection(cb: (err: Error | null, conn: Connection) => void): void;
    end(): void;
  }

  export function createConnection(options?: ConnectionOptions): Connection;
  export function createPool(options?: ConnectionOptions & { max?: number }): Pool;

  export interface SQLResult {
    ok: boolean;
    type: string;
    table?: string | null;
    /** 投影列名；rows[i][j] 与 columns[j] 一一对应。 */
    columns?: string[];
    /** 投影后的二维数组形式。 */
    rows?: unknown[][];
    /**
     * 与 rows 指向**同一份结果**的对象形式：raw[i] 的键恰好是 columns，
     * 值取自 rows[i]。聚合 / 计算列 / 标量子查询都包含在内（issue #43）。
     * 非 SELECT 语句可能没有此字段。
     */
    raw?: Array<Record<string, unknown>>;
    affectedRows?: number;
    insertId?: number | null;
    ids?: unknown[];
    error?: string;
  }

  export interface SQLOptions {
    allowComments?: boolean;
    safety?: boolean;
    allowWrites?: boolean;
    maxStatements?: number;
    allowStacked?: boolean;
    session?: Record<string, unknown>;
    /** 5.5.0+：原生 `?` 占位符绑定值（与 applyParams 的数组入参二选一） */
    params?: unknown[];
    /** 注册的标量函数：函数名 → 实现 */
    functions?: Record<string, (...fnArgs: unknown[]) => unknown>;
    /** 注册的聚合函数/聚合配置 */
    aggregates?: Record<string, unknown>;
    /** 单条语句/输入 SQL 长度上限（字节或字符），传 Infinity 关闭 */
    maxSqlLength?: number;
    /** 协议方言：'mysql' | 'pg' 等，影响 information_schema 与类型口径 */
    dialect?: string;
    /** information_schema 跨库枚举提供者（listDatabases / getDatabase） */
    infoSchemaProvider?: {
      listDatabases(): Promise<string[]>;
      getDatabase(name: string): Promise<unknown>;
    };
  }

  /** AST 节点：带字符串 type 的普通对象树 */
  export interface ASTNode {
    type: string;
    [key: string]: unknown;
  }

  /** 5.5.0+：AST 访问与改写 */
  export namespace AST {
    function walk(ast: unknown, visitor: (node: ASTNode, parent?: unknown, key?: string) => void | false, opts?: { post?: (node: ASTNode) => void }): unknown;
    function collect(ast: unknown, predicate: (node: ASTNode) => boolean): ASTNode[];
    function find(ast: unknown, predicate: (node: ASTNode) => boolean): ASTNode | null;
    function transform(ast: unknown, fn: (node: unknown) => unknown): unknown;
    function rewrite(ast: unknown, fn: (node: unknown) => unknown): unknown;
    function tables(ast: unknown): string[];
    function columns(ast: unknown): string[];
    function isNode(value: unknown): boolean;
    function cloneNode(node: unknown): unknown;
    class StatementVisitor {
      run(ast: unknown): unknown;
      visitDefault?(node: ASTNode): void;
      [key: string]: unknown;
    }
  }

  export function executeSQL(engine: unknown, sql: string, paramsOrOpts?: unknown[] | SQLOptions, opts?: SQLOptions): Promise<SQLResult>;
  export function parseSQL(sql: string): unknown;
  export function splitStatements(sql: string): string[];
  export function applyParams(sql: string, values: unknown[]): string;
  export function escapeValue(value: unknown): string;
  export function escapeId(value: string): string;
  export function walk(ast: unknown, visitor: (node: ASTNode) => void | false): unknown;
  export function transform(ast: unknown, fn: (node: unknown) => unknown): unknown;

  export interface DatabaseOptions {
    mode?: 'memory' | 'hybrid' | 'disk';
    autoSave?: boolean;
    autoSaveInterval?: number;
    memReserveMB?: number;
    flushInterval?: number;
    evictInterval?: number;
    encryptKey?: string;
    versioning?: boolean;
    wal?: boolean;
    walCheckpointOps?: number;
    walSyncInterval?: number;
    isolationLevel?: 'READ_COMMITTED' | 'REPEATABLE_READ';
    slowQueryThreshold?: number;
    fileLock?: boolean;
    /** JSON 快照是否格式化（默认 true，仅旧文件模式） */
    pretty?: boolean;
    /** 单表保留的版本快照条数（默认 50） */
    maxVersions?: number;
    /** 是否自动加载模块插件（默认 true） */
    modules?: boolean;
  }

  export interface DatastoreOptions {
    filename?: string;
    database?: unknown;
    engine?: unknown;
  }

  export class Database {
    constructor(filePath?: string, options?: DatabaseOptions);
    createTable(name: string, schema: Schema): Promise<unknown>;
    insert(table: string, data: Record<string, unknown>): Promise<unknown>;
    insertMany(table: string, rows: Record<string, unknown>[]): Promise<Row[]>;
    /** 轻量持久化屏障：只 fsync 已写入的 WAL 记录，不写全量快照。 */
    syncWAL(): this;
    find(table: string, filter?: Record<string, unknown>): Promise<Row[]>;
    findById(table: string, id: unknown): Promise<Row | null>;
    findByIds(table: string, ids: unknown[]): Promise<Row[]>;
    exists(table: string, filter?: Record<string, unknown>): boolean;
    hasTable(name: string): boolean;
    prepare(sql: string): PreparedStatement;
    query(sql: string, paramsOrOpts?: unknown[] | SQLOptions, opts?: SQLOptions): Promise<SQLResult>;
    update(table: string, filter: Record<string, unknown>, data: Record<string, unknown>): Promise<number>;
    updateById(table: string, id: unknown, data: Record<string, unknown>): Promise<WriteResult>;
    /** 按条件删除，运行时返回 `{ ok, count }`。 */
    removeWhere(table: string, filter: Record<string, unknown>): Promise<{ ok: boolean; count: number }>;
    removeById(table: string, id: unknown): Promise<WriteResult>;
    /** 按主键批量更新，返回 { ok, count }。 */
    updateByIds(table: string, entries: Array<[number | string, Record<string, unknown>]>): Promise<{ ok: boolean; count: number }>;
    /** 按主键批量删除，返回 { ok, count }。 */
    removeByIds(table: string, ids: Array<number | string>): Promise<{ ok: boolean; count: number }>;
    /** 按条件硬删除（nedb 语义），返回 { ok, count } */
    remove(table: string, filter: Record<string, unknown>, options?: RemoveOptions): Promise<{ ok: boolean; count: number }>;
    /** 按条件软删除（标记 `_deleted`），默认不可见、可恢复，返回 { ok, count } */
    softDelete(table: string, filter: Record<string, unknown>, options?: RemoveOptions): Promise<{ ok: boolean; count: number }>;
    /** 按条件物理清除已软删除的行，返回删除行数。 */
    purgeWhere(table: string, filter: Record<string, unknown>): Promise<number>;
    /** SQL 风格按条件删除（等价于 `DELETE FROM ... WHERE ...`），返回删除行数。 */
    delete(table: string, filter: Record<string, unknown>, options?: Record<string, unknown>): Promise<number>;
    truncate(table: string): number;
    count(table: string): Promise<number>;
    getTables(): string[];
    dropTable(name: string): Promise<void>;
    renameTable(oldName: string, newName: string): Promise<void>;
    getTableSchema(name: string): Schema | null;
    /** 写入当前数据目录快照（同步）。 */
    save(): void;
    backup(filePath: string, options?: Record<string, unknown>): unknown;
    restore(filePath: string): unknown;
    /** 导出全库行数据：`{ [table]: rows }`（同步）。 */
    export(options?: Record<string, unknown>): Record<string, Row[]>;
    import(data: Record<string, unknown>): unknown;
    flush(): Promise<this>;
    close(): void;
    start(): Promise<this>;
    stop(): Promise<this>;
    stats(): Record<string, unknown>;
    hasActiveTx(): boolean;
    begin(): unknown;
    commit(): unknown;
    rollback(): unknown;
    /** 事务模式（异步）：beginTx/commitTx/rollbackTx。 */
    beginTx(): Promise<unknown>;
    commitTx(): Promise<unknown>;
    rollbackTx(): Promise<unknown>;
    use(plugin: JSQLPlugin | string | ((db: Database) => void), opts?: Record<string, unknown>): this;
    unuse(pluginName: string): this;
    on(event: string, fn: (...args: any[]) => unknown): this;
    onEvent(fn: (event: string, data: unknown) => void): this;
    emit(eventName: string, data?: unknown): this;
    runHook(hookName: string, ...args: any[]): unknown;
    plugin(name: string): unknown;

    // ── 视图 / 触发器 ──────────────────────────────────────
    createView(name: string, queryFn: (db: Database) => unknown): void;
    dropView(name: string): void;
    getViews(): string[];
    createTrigger(name: string, options: { event: string; table: string; timing?: string }, callback: (...args: any[]) => unknown): void;
    dropTrigger(name: string): void;
    getTriggers(): Record<string, unknown>;

    // ── 备份 / 导入导出 ───────────────────────────────────
    verifyBackup(filePath: string): { ok: boolean; tables: number; rowCounts: Record<string, number>; mismatches: unknown[] };
    exportCSV(filePath: string, tableName: string, query?: Record<string, unknown>, options?: Record<string, unknown>): unknown;
    importCSV(filePath: string, tableName: string, options?: Record<string, unknown>): Promise<{ count: number; warnings: unknown[] }>;

    // ── 迁移 / 版本快照 ────────────────────────────────────
    addMigration(migration: { version: number; name?: string; up: (db: Database) => Promise<void>; down: (db: Database) => Promise<void> }): void;
    migrate(targetVersion?: number): Promise<unknown>;
    snapshot(tableName: string): void;
    undo(tableName: string, steps?: number): number;
    getVersions(tableName: string): unknown[];

    // ── 变更流 / 响应式 ─────────────────────────────────────
    onChange(callback: (event: { type: string; table: string; data: unknown; timestamp: number }) => void): () => void;
    createChangeStream(): unknown;

    // ── 附加库 ─────────────────────────────────────────────
    attach(name: string, db: Database): void;
    detach(name: string): void;
    getAttached(): Record<string, Database>;

    // ── 事务 / 隔离级别 ─────────────────────────────────────
    inTransaction(): boolean;
    markTxFailed(err?: Error): void;
    getTransactionState(): { active: boolean; readOnly: boolean; failed: boolean; isolation: string; lastError: Error | null; savepoints: string[] };
    getIsolationLevel(): string;
    setIsolationLevel(level: string): void;

    // ── 慢查询 / 恢复 / 元信息 ──────────────────────────────
    getSlowQueries(limit?: number): unknown[];
    clearSlowQueries(): void;
    setSlowQueryThreshold(ms: number): void;
    getCorruptTables(): Record<string, unknown>;
    getMetaCorruption(): Record<string, unknown> | null;
    getRecoveryReport(): Record<string, unknown> | null;
    getWALInfo(): { enabled: boolean; path: string | null; pendingOps: number; flushedCount: number; replaySummary: Record<string, unknown> | null; lastError: { message: string; code: string | number | null } | null };
    getFormatInfo(): Record<string, unknown> | null;
    getPersistedTableSchema(name: string): Schema | null;
    getCommittedRows(name: string): Row[];
    scheduleFlush(): void;
    convertToColumnar(tableName: string): unknown;
    convertToRow(tableName: string): unknown;
    findByIdsRaw(tableName: string, ids: Array<number | string>): Row[];
    /** 向量检索（v6.12）：按 `column` 到 `query` 的距离升序返回命中行。 */
    vectorSearch(tableName: string, column: string, query: string | number[], options?: { k?: number; metric?: 'cosine' | 'l2' | 'inner'; filter?: Record<string, unknown> }): Promise<Array<{ row: Record<string, unknown>; distance: number }>>;
  }

  export class Table {
    constructor(name: string, schema: Schema, db?: unknown);
    insert(data: Record<string, unknown>): Row;
    insertMany(rows: Record<string, unknown>[]): Row[];
    upsert(data: Record<string, unknown>): Row;
    find(filter?: Record<string, unknown>): Row[];
    findOne(filter?: Record<string, unknown>): Row | null;
    findById(id: unknown): Row | null;
    findAll(): Row[];
    exists(filter?: Record<string, unknown>): boolean;
    updateById(id: number | string, data: Record<string, unknown>): number;
    removeById(id: number | string): number;
    /** 清空整表，返回删除行数。 */
    truncate(): number;
    /** ALTER TABLE ADD COLUMN：position 为 AFTER <col> / FIRST 位置子句。 */
    addColumn(field: string, definition: FieldDef, position?: string): void;
    count(filter?: Record<string, unknown>): number;
    where(conditions: Record<string, unknown>): unknown;
    update(query: Record<string, unknown>, updates: Record<string, unknown>, opts?: Record<string, unknown>): unknown;
    remove(query?: Record<string, unknown>): unknown;
    describe(): { name: string; columns: Record<string, unknown>; primaryKey: string | null; rowCount: number; [key: string]: unknown };
    /** 返回表内全部行（与 `find({})` 同口径）。 */
    toJSON(): Row[];
    createIndex(field: string, opts?: Record<string, unknown>): unknown;
    dropIndex(field: string): unknown;
    createBTreeIndex(field: string, unique?: boolean): unknown;
    dropColumn(field: string): void;
    renameColumn(oldName: string, newName: string): void;
    modifyColumn(field: string, definition: Record<string, unknown>): void;
    purge(query?: Record<string, unknown>): number;
    removeSoft(query?: Record<string, unknown>): number;
    restore(query?: Record<string, unknown>): unknown;
    selectInto(newTableName: string, newSchema: Schema, query?: Record<string, unknown>): Table;
    textSearch(field: string, terms: string | string[]): Row[];
    toColumnar(): unknown;
    toRow(): unknown;
    isColumnar(): boolean;
    on(event: string, fn: (...args: any[]) => unknown): this;
    off(event: string, fn: (...args: any[]) => unknown): this;
  }

  export class Query {
    constructor(table: unknown);
    select(fields: string[] | string): this;
    where(conditions: Record<string, unknown>): this;
    orderBy(field: string, dir?: 'asc' | 'desc'): this;
    orderByDesc(field: string): this;
    limit(n: number): this;
    offset(n: number): this;
    paginate(page: number, pageSize: number): this;
    distinct(field: string): this;
    groupBy(fields: string[] | string): this;
    having(expr: unknown): this;
    as(fieldName: string): this;
    case(whenClauses: Array<{ when: Record<string, unknown>; then: unknown }>, elseExpr?: unknown): this;
    window(fn: string, field: string, partitionBy: string, dir?: 'asc' | 'desc'): this;
    useHashJoin(): this;
    useNestedLoop(): this;
    join(otherTable: string | Table, localField: string, foreignField: string, as?: string): this;
    leftJoin(otherTable: string | Table, localField: string, foreignField: string, as?: string): this;
    rightJoin(otherTable: string | Table, localField: string, foreignField: string, as?: string): this;
    union(query: Query): this;
    explain(): this;
    cache(ttlMs?: number): this;
    invalidateCache(): this;
    sum(field: string): number | null;
    avg(field: string): number | null;
    min(field: string): number | null;
    max(field: string): number | null;
    groupStats(field: string): unknown[];
    get(): Row[];
    first(): Row | null;
    exists(): boolean;
    count(): number;
    /** 按当前过滤条件批量更新，返回更新行数。 */
    update(updates: Record<string, unknown>): number;
    /** 按当前过滤条件删除，返回删除行数。 */
    remove(): number;
    /** 返回等价的 SQL 字符串（调试用）。 */
    toSQL(): string;
  }

  export class BTree {
    constructor(order?: number, unique?: boolean);
    /** 不同键的数量（只读）。 */
    readonly size: number;
    insert(key: unknown, value: unknown): void;
    search(key: unknown): number[];
    searchMany(keys: unknown[]): number[];
    prefix(prefix: string): number[];
    range(min: unknown, max: unknown): number[];
    greaterThan(min: unknown): number[];
    lessThan(max: unknown): number[];
    greaterThanEqual(min: unknown): number[];
    lessThanEqual(max: unknown): number[];
    /** 删除某键下的某一行；返回是否实际删掉了行。 */
    remove(key: unknown, rowIndex: number): boolean;
    /** 全部叶子条目（键 + 行索引数组）。 */
    entries(): Array<{ key: unknown; value: number[] }>;
    /** 清空索引。 */
    clear(): void;
    /** 从数据行批量重建索引。 */
    rebuild(rows: unknown[], getKey: (row: unknown) => unknown): void;
  }

  export class Cache {
    constructor(options?: Record<string, unknown>);
    get(key: string): unknown;
    /** 写入标量值，返回 Redis 口径 'OK'。 */
    set(key: string, value: unknown, ttlMs?: number): 'OK';
    /** 删除一个或多个键，返回实际删除条数。 */
    del(...keys: string[]): number;
    exists(...keys: string[]): number;
    keys(pattern?: string): string[];
    type(key: string): string;
    expire(key: string, seconds: number): number;
    ttl(key: string): number;
    persist(key: string): number;
    incr(key: string): number;
    decr(key: string): number;
    incrby(key: string, increment: number | bigint): number | bigint;
    decrby(key: string, decrement: number | bigint): number | bigint;
    hset(key: string, field: string, value: unknown): number;
    hget(key: string, field: string): string | null;
    hgetall(key: string): Record<string, string> | null;
    hdel(key: string, ...fields: string[]): number;
    hkeys(key: string): string[];
    hlen(key: string): number;
    lpush(key: string, ...values: unknown[]): number;
    rpush(key: string, ...values: unknown[]): number;
    lpop(key: string): string | null;
    rpop(key: string): string | null;
    llen(key: string): number;
    lrange(key: string, start: number, stop: number): string[];
    sadd(key: string, ...members: unknown[]): number;
    srem(key: string, ...members: unknown[]): number;
    smembers(key: string): string[];
    sismember(key: string, member: unknown): number;
    scard(key: string): number;
    flushall(): 'OK';
    flushdb(): 'OK';
    dbsize(): number;
    select(index: number): 'OK';
    save(): 'OK' | null;
    close(): void;
  }

  export class Plugin {
    static create(plugin: JSQLPlugin): JSQLPlugin;
    onEvent(fn: (event: string, data: unknown) => void): this;
    on(hook: JSQLHook, fn: (...args: any[]) => unknown): this;
    install(fn: (...args: any[]) => unknown): this;
    expose(api: unknown): this;
    build(): unknown;
  }

  export class ModuleManager {
    constructor(opts?: { cwd?: string });
    save(): this;
    list(): unknown[];
    find(name: string): unknown;
    add(address: string, opts?: Record<string, unknown>): this;
    enable(name: string, opts?: Record<string, unknown>): this;
    disable(name: string): this;
    enableAll(): this;
    disableAll(): this;
    applyTo(engine: JSQL): void;
    unapply(name: string, engine?: JSQL): this;
    api(...args: any[]): this;
    remove(name: string): this;
    get(name: string): unknown;
  }

  export class JSQL_Error extends Error {
    code: number | string;
    details?: Record<string, unknown>;
    timestamp?: string;
    toJSON(): { error: boolean; code: number | string; message: string; details?: Record<string, unknown>; timestamp?: string };
  }

  export const ErrorCodes: Record<string, { code: number; msg: string }>;

  export class JSQLFormat {
    constructor(path: string, encryptKey?: unknown);
    formatInfo(): unknown;
    saveAll(allTables: Record<string, unknown>): unknown;
    writeTable(name: string, schema: Schema, rows: Record<string, unknown>[], pkField?: string): unknown;
    writeRows(name: string, schema: Schema, upserts: Record<string, unknown>[], deletes: unknown[], pkField?: string): unknown;
    scanLocators(name: string): unknown;
    readRowAt(block: number, off: number): unknown;
    readTableSync(name: string): unknown;
    readTable(name: string): unknown;
    findRow(name: string, pkValue: unknown): unknown;
    appendRows(name: string, schema: Schema, rows: Record<string, unknown>[], pkField?: string): unknown;
  }

  export class Datastore {
    constructor(options?: DatastoreOptions);
    insert(docs: unknown): Promise<unknown>;
    find(query?: unknown, projection?: unknown): Promise<unknown[]>;
    findOne(query?: unknown): Promise<unknown | null>;
    update(query: unknown, update: unknown, options?: Record<string, unknown>): Promise<number>;
    remove(query: unknown, options?: Record<string, unknown>): Promise<number>;
    count(query?: unknown): Promise<number>;
    loadDatabase(): Promise<void>;
    ensureIndex(options?: { fieldName?: string; unique?: boolean }): Promise<{ fieldName?: string; unique: boolean }>;
    removeIndex(fieldName: string): Promise<number>;
    getIndexes(): Promise<Array<{ fieldName?: string; unique: boolean }>>;
    compactDatafile(cb?: (err?: Error) => void): Promise<void>;
    compaction(): Promise<void>;
    stop(): Promise<void>;
  }

  // ── 顶层具名导出（S12-07）──────────────────────────────────
  /** jsql 1.0.0 怀旧兼容层（同步 createTable/dropTable + db.<表名> 属性）。 */
  export const compatV1: Record<string, unknown>;
  export const definePlugin: (name: string, def?: Record<string, unknown>) => Plugin;
  export const HOOKS: string[];
  export const plugins: Record<string, unknown>;
  /** HTTP 客户端构造选项（lib/client.js 的 JSQL 类）。 */
  export interface HttpJSQLOptions {
    host?: string;
    port?: number;
    db?: string;
    database?: string;
    dataDir?: string;
    authToken?: string;
    token?: string;
    timeoutMs?: number;
    idColumn?: string;
  }

  /** HTTP 客户端（lib/client.js 运行时方法集）：与引擎类 JSQL 分离声明，避免类型漂移。 */
  export class HttpJSQLClient {
    constructor(opts?: HttpJSQLOptions);
    start(): Promise<void>;
    stop(): Promise<void>;
    createTable(name: string, schema: Schema): Promise<unknown>;
    dropTable(name: string): Promise<unknown>;
    insert(table: string, data: Record<string, unknown> | Record<string, unknown>[]): Promise<unknown>;
    insertMany(table: string, data: Record<string, unknown>[]): Promise<unknown>;
    findById(table: string, id: number | string | bigint): Promise<Row | null>;
    find(table: string, filter?: Record<string, unknown>): Promise<Row[]>;
    count(table: string, filter?: Record<string, unknown>): Promise<number>;
    updateById(table: string, id: number | string, data: Record<string, unknown>): Promise<unknown>;
    removeById(table: string, id: number | string): Promise<unknown>;
    updateByFilter(table: string, filter: Record<string, unknown>, data: Record<string, unknown>): Promise<unknown>;
    removeByFilter(table: string, filter: Record<string, unknown>): Promise<unknown>;
  }

  /** HTTP 客户端（直连本机外置 jsql-server 进程）。 */
  export const HttpJSQL: typeof HttpJSQLClient;
  /** SQL 工具模块（executeSQL / parseSQL / applyParams / escapeValue / escapeId 等）。 */
  export const SQL: Record<string, unknown>;
  export function tokenize(sql: string): unknown;
  /** mysql / mysql2 兼容层（createConnection / createPool）。 */
  export const mysql: Record<string, unknown>;
  export const mysql2: Record<string, unknown>;
  export function enableMySQLCompat(opts?: { global?: boolean; force?: boolean }): Record<string, unknown>;
  export function injectMySQLCompat(mod: Record<string, unknown>): boolean;

  export class PgServer {
    constructor(options?: Record<string, unknown>);
    listen(cb?: (err?: Error) => void): this;
    close(cb?: () => void): void;
    readonly address: { port: number; address: string; family: string } | null;
  }
  export function createPgServer(options?: Record<string, unknown>): PgServer;

  export class MongoServer {
    constructor(options?: Record<string, unknown>);
    listen(cb?: (err?: Error) => void): this;
    close(cb?: () => void): void;
    readonly address: { port: number; address: string; family: string } | null;
  }
  export function createMongoServer(options?: Record<string, unknown>): MongoServer;

  export class MultiServer {
    constructor(options?: Record<string, unknown>);
    listen(cb?: (err?: Error) => void): this;
    close(cb?: () => void): void;
    readonly address: { port: number; address: string; family: string } | null;
  }
  export function createMultiServer(options?: Record<string, unknown>): MultiServer;

  export class TUIShell {
    constructor(options?: Record<string, unknown>);
    /** 进入交互 / 批处理主循环（批处理模式执行完 stdin 后返回）。 */
    run(): Promise<void>;
    /** 兼容占位：TUI 自有进程，无可独立监听的端口。 */
    listen(): void;
  }
  export function createTUI(options?: Record<string, unknown>): TUIShell;

  /** ELF 字节码引擎（Cranelift JIT）。结果统一为 i64 精确的 BigInt。 */
  export const elfvm: {
    /** JIT 执行 .elf，可用于可信字节码 */
    run(file: string, arg?: number): bigint;
    /** 解释器执行 .elf（全程边界检查，适合不可信输入） */
    runInterp(file: string): bigint;
    /** 当前原生二进制是否带 ELF 引擎 */
    available(): boolean;
  };
}

export = JSQLNeo;
