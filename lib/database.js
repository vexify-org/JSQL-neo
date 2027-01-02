// © Vexify 2026 All Rights Reserved.
/**
 * JSQL Database — 数据库管理器 v2.0
 * WAL、文件锁、事务隔离级别、慢查询日志、错误码体系
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const Table = require('./table');
const { createError, JSQL_Error, ErrorCodes } = require('./errors');
const bigintJson = require('./bigint_json');
const { rankVectorRows } = require('./vector');

/**
 * 构造带补充说明的错误。
 *
 * 为什么不能直接用 createError：它的消息来自错误码目录的模板，
 * 只把 %s 换成参数 —— ER_NO_TRANSACTION 的模板里没有 %s，
 * 自定义说明会被整段丢弃，用户只能看到一句 "No transaction in progress"，
 * 不知道该怎么做。这里沿用同一个 MySQL 错误码（保证兼容），
 * 但在标准消息后面补上有用的提示。
 */
function errorWithHint(codeKey, hint) {
    const t = ErrorCodes[codeKey];
    if (!t) return new JSQL_Error(1105, hint, { errno: 1105, sqlState: 'HY000' });
    const msg = hint ? `${t.msg}: ${hint}` : t.msg;
    return new JSQL_Error(t.code, msg, { codeKey });
}

/** 数值构造选项归一：非有限数（字符串 / NaN / Infinity / 空值）回退默认值。 */
function finiteOption(value, fallback) {
    if (value === undefined || value === null || value === '') return fallback;
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
}
const JSQLFormat = require('./jsql_format');

// audit10 G9 (#694/#699)：持久化格式版本护栏。
// 落盘文件（legacy `.json` 快照、`.jsql` 超级块、目录 `meta.json`、迁移 JSON 载荷）
// 写入独立的 formatVersion / producer 标识；打开侧先比对：
//   · formatVersion 高于当前支持版本 → 明确报「格式不兼容」，不按当前结构静默解析；
//   · 无 version 字段（6.10.3 之前的旧文件）→ 按旧格式回退解析，并标注 legacy，不拒绝。
const FILE_FORMAT_VERSION = 1;
const PRODUCER_NAME = 'jsql-neo';
const PRODUCER_VERSION = require('../package.json').version;

// S10-08：createTable 允许的列类型枚举（与 table.js / sql.js DDL 识别口径并集）。
const KNOWN_COLUMN_TYPES = new Set([
    'integer', 'int', 'bigint', 'smallint', 'tinyint', 'mediumint', 'number',
    'float', 'double', 'real', 'decimal', 'numeric',
    'boolean', 'bool',
    'string', 'text', 'varchar', 'char',
    'date', 'datetime', 'timestamp', 'time',
    'object', 'json', 'array', 'any',
    'blob', 'binary', 'vector'
]);

// schema 内部元数据键（不参与列定义校验）。
const SCHEMA_META_KEYS = new Set(['__uniqueGroups__', '__indexes__', '_softDelete']);

// 进程内存活触发器回调缓存：备份文件无法序列化闭包，同一进程内 restore 时按
// 「名称+事件+目标表」签名复用仍存活的回调；跨进程恢复缓存为空，回退占位回调
// 并在恢复结果里标注 callbackBound:false，由调用方重新绑定业务处理器。
const _liveTriggerCallbacks = new Map();
const _triggerKey = (name, event, table) => `${name}|${event}|${table}`;

// live 表达到该行数后也挂上行级 LRU：此前只有从磁盘 reload 的表才有
// rowCache，运行时新建的大表一直整表常驻，最终被整表驱逐或 OOM（#127）。
const ROW_CACHE_MIN_ROWS = 1000;
const { valuesEqual } = require('./objectid');
const {
  createHookRegistry, applyPlugin, unapplyPlugin, buildPluginContext, registerHook,
  runHooks, getPluginApis
} = require('./plugin');

/**
 * 解析字段简写类型字符串，如 'integer primary key'、'string unique'、
 * 'integer primary key auto_increment'、'datetime default now'
 * @param {string} str - 简写字符串（已小写化）
 * @returns {object} { type, primaryKey, unique, autoIncrement, required, ... }
 */
function parseFieldShorthand(str) {
    const def = { type: str };
    const strip = (re) => {
        const next = def.type.replace(re, '').trim();
        def.type = next || def.type;
    };
    // A22-S13-01：解析向量简写 `vector(<n>)`：抽出维度写入 vectorDim，
    // 类型名归一为 'vector'（与 SQL DDL `VECTOR(3)`、对象 schema 口径对齐）。
    let shorthandVectorDim;
    const vm = /\bvector\s*\(\s*(\d+)\s*\)/i.exec(def.type);
    if (vm) {
        shorthandVectorDim = Number(vm[1]);
        def.type = def.type.replace(vm[0], '').trim();
    }
    if (/\bprimary\s+key\b/i.test(def.type)) { def.primaryKey = true; strip(/\bprimary\s+key\b/gi); }
    if (/\bauto_?increment\b/i.test(def.type)) { def.autoIncrement = true; strip(/\bauto_?increment\b/gi); }
    if (/\bnot\s+null\b/i.test(def.type)) { def.required = true; strip(/\bnot\s+null\b/gi); }
    if (/\bunique\b/i.test(def.type)) { def.unique = true; strip(/\bunique\b/gi); }
    if (/\bdefault\s+(\S+)/i.test(def.type)) {
        const m = def.type.match(/\bdefault\s+(\S+)/i);
        def.default = m[1].replace(/^['"]|['"]$/g, '');
        strip(/\bdefault\s+\S+/gi);
    }
    if (shorthandVectorDim !== undefined) {
        if (!Number.isInteger(shorthandVectorDim) || shorthandVectorDim < 1) {
            throw new Error(`Invalid VECTOR dimension: ${shorthandVectorDim}`);
        }
        def.vectorDim = shorthandVectorDim;
        def.type = 'vector';
    }
    return def;
}

/**
 * 深度相等比较两个行对象（用于无主键表的行匹配）。
 * 剥离内部字段（_rid, _deleted）后逐字段比较。
 */
function _rowDeepEqual(a, b) {
    if (a === b) return true;
    if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
    const strip = (obj) => {
        const out = {};
        for (const [k, v] of Object.entries(obj)) {
            if (k === '_rid' || k === '_deleted') continue;
            out[k] = v;
        }
        return out;
    };
    const sa = strip(a), sb = strip(b);
    const ka = Object.keys(sa), kb = Object.keys(sb);
    if (ka.length !== kb.length) return false;
    for (const k of ka) {
        if (!Object.prototype.hasOwnProperty.call(sb, k)) return false;
        const va = sa[k], vb = sb[k];
        if (va === vb) continue;
        if (va === null || va === undefined || vb === null || vb === undefined) return false;
        if (typeof va === 'number' && typeof vb === 'number' && va === vb) continue;
        if (String(va) !== String(vb)) return false;
    }
    return true;
}

class Database {
    /**
     * @param {string} filePath - 数据库文件/目录路径，传 null 或 ':memory:' 使用内存模式
     * @param {object} options
     * @param {string} options.mode - 存储模式：
     *   'memory'（默认）：纯内存，不落盘
     *   'hybrid'（混合，Redis 式）：先写内存，后台异步慢慢刷盘；内存充足（默认预留 0.5GB 余量）
     *     则数据常驻内存作为缓存；内存紧张时按 LRU 驱逐最冷表（已落盘），查询时自动从磁盘加载
     *   'disk'（磁盘模式）：写入后尽快刷盘，内存只做读写缓存
     * @param {number} options.memReserveMB - 内存余量 MB（默认 512，即预留 0.5GB）
     * @param {number} options.flushInterval - 脏表后台刷盘间隔 ms（默认 hybrid 200 / disk 50，0 = 每次写后立即刷）
     * @param {number} options.evictInterval - 内存压力检查间隔 ms（默认 1000）
     * @param {boolean} options.autoSave - 是否自动保存（默认 true，仅旧文件模式）
     * @param {number} options.autoSaveInterval - 自动保存间隔 ms（默认 0，仅旧文件模式）
     * @param {boolean} options.pretty - JSON 是否格式化（默认 true，仅旧文件模式）
     * @param {string} options.encryptKey - 加密密钥（16/24/32 字节），启用 AES-256-CBC
     * @param {boolean} options.versioning - 是否启用版本历史（默认 false）
     * @param {boolean} options.wal - 是否启用 WAL（默认 true：文件模式写入立即 append 到内核，fsync 按
     *   walSyncInterval 合并；内存模式自动禁用；传 false 关闭；目录 hybrid/disk 模式与加密库默认关闭）
     * @param {number} options.walCheckpointOps - WAL 累积多少条后自动做一次快照检查点（默认 1000，0 禁用）
     * @param {number} options.walSyncInterval - WAL fsync 合并窗口 ms（默认 20）。写入仍立即 write() 到内核，
     *   进程崩溃 / kill -9 不丢已提交写入；fsync 按窗口合并以摊薄磁盘刷写成本（掉电最多丢一个窗口，
     *   等价 SQLite WAL 的 synchronous=NORMAL）。传 0 恢复「每条写入立即 fsync」的严格模式。
     * @param {string} options.isolationLevel - 事务隔离级别 'READ_COMMITTED' | 'REPEATABLE_READ'（默认 'READ_COMMITTED'）
     * @param {number} options.slowQueryThreshold - 慢查询阈值 ms（默认 100，0 记录全部，<0 禁用）
     * @param {boolean} options.fileLock - 是否启用文件锁（默认 true：文件/目录模式开启，内存模式关闭）
     */
    constructor(filePath, options = {}) {
        // S10-05：filePath 只接受 null/undefined（内存模式）或字符串；此前 number/object/
        // array/boolean 一路走到扩展名判断处才抛裸 TypeError（endsWith is not a function）。
        if (filePath !== null && filePath !== undefined && typeof filePath !== 'string') {
            throw createError('ER_INVALID_PATH', String(filePath));
        }
        this._filePath = filePath;
        this._memoryMode = !filePath || filePath === ':memory:';
        this._options = {
            autoSave: options.autoSave !== false,
            autoSaveInterval: options.autoSaveInterval || 0,
            pretty: options.pretty !== false
        };

        // 存储模式: 'memory' | 'hybrid' | 'disk' | null(旧文件模式: 全量 save)
        this._mode = options.mode || (this._memoryMode ? 'memory' : null);
        this._dirMode = this._mode === 'hybrid' || this._mode === 'disk';
        // S10-15：数值选项先归一为有限数并校验下界，字符串/NaN/脏值不再进入内存预算与定时器。
        const memReserveMB = finiteOption(options.memReserveMB, 512);
        this._memReserve = (memReserveMB >= 0 ? memReserveMB : 512) * 1024 * 1024;
        const flushFallback = this._mode === 'disk' ? 50 : 200;
        const flushInterval = finiteOption(options.flushInterval, flushFallback);
        this._flushInterval = flushInterval >= 0 ? flushInterval : flushFallback;
        const evictInterval = finiteOption(options.evictInterval, 1000);
        this._evictInterval = evictInterval > 0 ? evictInterval : 1000;
        this._dirtyTables = new Set();
        this._flushTimer = null;
        this._monitorTimer = null;
        this._lastAccess = {};
        this._meta = { version: 1, tables: {} };

        this._tables = {};
        this._dirty = false;
        this._autoSaveTimer = null;
        this._loading = false;
        this._transaction = null;
        // audit13 F/02：当前事务访问模式 / 隔离级别（两条事务路径共用），
        // 只读事务内的写语句在写入口被拒绝。
        this._txReadOnly = false;
        this._txIsolation = null;
        // audit16 D-08：当前事务内最近一条语句是否失败（MySQL 口径：语句级回滚、
        // 事务仍可继续；仅作可观测标记，不阻塞后续语句）。提交 / 回滚后清除。
        this._txFailed = false;
        this._txLastError = null;
        // audit16 D-03：索引名登记表（索引名 → {table, columns, unique}），随事务快照回滚。
        this._indexRegistry = new Map();
        // audit14 D-05：SET TRANSACTION READ ONLY/READ WRITE 暂存的下一事务访问模式，BEGIN 后清除
        this._pendingAccessMode = null;
        // 事务标签序列号：跨事务单调递增（_txId 仅作活跃事务标记，提交/回滚后置 undefined），
        // 避免下一轮事务标签从 tx1 重启、与仍留在 WAL 里的上一轮帧碰撞。
        this._txSeq = 0;
        // #320：encryptKey 的字节长度必须落在 AES 密钥长度集合 {16, 24, 32} 内。
        // 此前构造阶段不校验，写入侧用 padEnd(32).slice(0, 32) 兜底：
        //   · 1 字节密钥被空格补齐到 32 字节 → 有效熵只有 1 字节，属可爆破弱密钥
        //   · 48 字节密钥被静默截断到 32 字节 → 用户高估密钥熵值
        // 两者都只在事后审计密钥时才发现。这里构造时直接抛错。
        this._encryptKey = options.encryptKey === undefined || options.encryptKey === null
            ? null
            : options.encryptKey;
        if (this._encryptKey !== null && this._encryptKey !== undefined) {
            // S10-04：密钥类型与长度同口径在构造期校验；number/Buffer/boolean 等非字符串
            // 此前靠 String(key) 算长度混过校验，落盘/读盘调 padEnd 才抛裸 TypeError。
            if (typeof this._encryptKey !== 'string') {
                const err = new Error('encryptKey must be a string of 16, 24 or 32 bytes');
                err.code = 'ER_INVALID_KEY';
                err.errno = 1820;
                err.sqlState = 'HY000';
                throw err;
            }
            const keyBytes = Buffer.byteLength(this._encryptKey, 'utf8');
            // S10-02：空串此前被 `|| null` 当作 falsy 置空，绕过长度校验静默关闭加密；
            // 空串与非法长度同口径拒绝（ER_INVALID_KEY），不能既不报错又悄悄明文落盘。
            if (keyBytes === 0 || (keyBytes !== 16 && keyBytes !== 24 && keyBytes !== 32)) {
                const err = new Error(
                    `Invalid encryptKey length: ${keyBytes} bytes (expected 16, 24 or 32)`
                );
                err.code = 'ER_INVALID_KEY';
                err.errno = 1820;
                err.sqlState = 'HY000';
                throw err;
            }
        }
        this._versioning = options.versioning || false;
        this._versions = {};       // tableName -> [{ rows, timestamp }]
        // S10-11：显式 0 表示不保留版本，不能被 `||` 折叠成默认 50；负数/非整数归一默认。
        const maxVersions = finiteOption(options.maxVersions, 50);
        this._maxVersions = Number.isInteger(maxVersions) && maxVersions >= 0 ? maxVersions : 50;
        this._plugins = [];
        this._hooks = createHookRegistry();
        this._eventListeners = [];

        // P1: {modules:true} 自动加载插件（mod.config + ~/.jsql/plugins/）
        this._autoPlugins = options.modules !== false;
        if (this._autoPlugins) {
            this._loadAutoPlugins();
        }
        this._tableNames = new Set(Object.keys(this._tables));
        this._migrations = [];
        this._observers = [];      // 响应式观察者
        this._views = {};           // 视图 { name: { query, table } }
        this._triggers = {};        // 触发器 { name: { event, table, callback } }
        this._attached = {};        // 附加数据库 { name: db }
        this._changeStream = null; // 变更流

        // WAL（Write-Ahead Logging）：文件模式下默认开启，每次写入立即追加并 fsync，
        // 不再依赖「内存中改完、退出时 save()」的旧语义。
        if (this._memoryMode) this._walEnabled = false;
        else if (this._dirMode) this._walEnabled = options.wal === true;
        else if (this._encryptKey) this._walEnabled = options.wal === true; // WAL 为明文，加密库需显式开启
        else this._walEnabled = options.wal !== false;
        // S10-14：内存模式 WAL 已禁用，不再回显由 filePath 拼出的伪路径（:memory:.wal）。
        this._walPath = this._memoryMode ? null : (this._filePath ? this._filePath + '.wal' : null);
        this._walOps = [];          // WAL 操作日志（内存镜像）
        this._walFlushedCount = 0;  // 已落盘记录数（append-only 增量追加用）
        this._walError = null;      // #263：最近一次 WAL 落盘失败（供上层查询）
        // #260：目录模式的静态加密（与 legacy 单文件模式语义一致）。
        // _aesKey 是由用户密钥派生的 32 字节 AES-256 密钥。
        this._aesKey = this._encryptKey
            ? crypto.scryptSync(
                Buffer.from(String(this._encryptKey), 'utf8'),
                Buffer.from('jsql-neo-static-encryption-v1', 'utf8'),
                32)
            : null;
        this._walReplaying = false; // 回放中：抑制再次写日志
        this._walReplaySummary = null;
        this._metaCorrupt = null;   // #453：meta.json 损坏/兜底恢复的排障记录
        // audit10 G9：打开侧恢复可见性记录（快照/WAL 配套是否齐全、是否仅 WAL 重建、
        // 截断尾帧、损坏快照等），供 getRecoveryReport() 对外查询；未发生异常时为 null。
        this._recoveryReport = null;
        // audit10 G9：本库文件的格式版本/生产方标识（旧文件无字段时记 legacy: true）。
        this._fileFormat = null;
        this._walOpCount = 0;       // 自上次检查点以来的操作数
        this._walCheckpointOps = options.walCheckpointOps !== undefined ? options.walCheckpointOps : 1000;
        this._walCheckpointScheduled = false;
        // 落盘策略：write() 立即执行（进程崩溃/ kill -9 安全），fsync 合并到时间窗口内批量执行。
        // 逐条 fsync 是此前单条写入只有 ~1k/s 的根因；合并后吞吐提升一个数量级，
        // 同时保留「已提交写入在进程崩溃后不丢」的承诺（掉电窗口外的数据仍在页缓存里）。
        this._walSyncInterval = options.walSyncInterval !== undefined ? Number(options.walSyncInterval) : 20;
        if (!(this._walSyncInterval >= 0)) this._walSyncInterval = 20;
        this._walFd = null;         // 常驻追加句柄（避免每次 open/close 的系统调用）
        this._walFdPath = null;     // 句柄绑定的路径（路径变化时需重开，不能写到旧 inode）
        this._walDirReady = false;  // 目录已确保存在（避免每次 existsSync）
        this._walNeedsSync = false; // 有已 write() 但尚未 fsync 的数据
        this._walSyncTimer = null;

        // 事务隔离：默认 READ_COMMITTED（每条语句读到最新已提交数据）；
        // 传 'REPEATABLE_READ' 则固定事务开始时的行快照。
        // S10-06：构造路径与 setIsolationLevel 同口径白名单校验，非法级别不再原样回显。
        this._isolationLevel = options.isolationLevel === undefined ? 'READ_COMMITTED' : options.isolationLevel;
        if (!['READ_COMMITTED', 'REPEATABLE_READ'].includes(this._isolationLevel)) {
            throw createError('ER_NOT_SUPPORTED', `Isolation level '${this._isolationLevel}' is not supported. Use READ_COMMITTED or REPEATABLE_READ.`);
        }

        // JSql 格式 (binary block-based)
        this._jsqlMode = this._filePath && this._filePath.endsWith('.jsql');
        this._jsqlFormat = this._jsqlMode ? new JSQLFormat(this._filePath, this._encryptKey) : null;

        // 文件锁
        // #295：默认开启文件锁，避免两个实例静默互相覆盖
        this._fileLockEnabled = options.fileLock !== false && !this._memoryMode;
        this._lockFd = null;
        this._lockPath = this._filePath ? this._filePath + '.lock' : null;

        // 慢查询日志（S10-15：非有限数归一默认 100；负数按既有语义表示禁用）
        this._slowQueryThreshold = finiteOption(options.slowQueryThreshold, 100);
        this._slowQueries = [];

        // audit11 B/06：构造期预检数据路径可写性，不可写/路径被普通文件占用时
        // 在打开阶段就抛带路径与修复建议的语义错误，而不是首写才甩裸 errno。
        this._ensureWritablePath();

        // 从文件加载
        // 注意：即使数据文件不存在也要走 _load()，因为可能存在「上次崩溃前
        // 只写了 WAL、快照尚未落盘」的情况 —— 此时必须回放 WAL 才能恢复数据。
        // 旧实现在这里用 fs.existsSync 直接短路，导致新建库后崩溃丢数据。
        if (!this._memoryMode && !this._dirMode) {
            const hasDataFile = this._filePath ? fs.existsSync(this._filePath) : false;
            const hasWal = this._walEnabled && this._walPath && fs.existsSync(this._walPath);
            // #295：即使数据文件尚不存在也要先拿锁，否则两个新实例会同时写同一路径
            this._loading = true;
            this._acquireLock();
            try {
                if (hasDataFile || hasWal) this._load();
                // audit10 G9 #696：快照存在而配套 WAL 缺失时，无法从库内区分
                // 「干净检查点状态」与「备份漏拷 WAL」。这里留下明确排查记录：
                // 最近一批检查点之后提交的写入可能未被恢复，需核对备份是否带上了 WAL。
                if (hasDataFile && !hasWal && !this._recoveryReport) {
                    this._recoveryReport = {
                        source: 'snapshot',
                        walMissing: true,
                        partial: false,
                        warnings: ['WAL file not found next to snapshot; if this DB was restored from a backup, verify the .wal was copied alongside.'],
                        at: Date.now()
                    };
                }
            } catch (err) {
                // R18-B3：错误密钥/损坏快照等打开失败也必须释放 .lock；此前锁永久残留，
                // 同进程立即用正确密钥重开会卡在 Lock wait timeout。
                this._loading = false;
                try { this._releaseLock(); } catch (_) { /* 忽略清理失败 */ }
                if (this._walCloseFd) {
                    try { fs.closeSync(this._walCloseFd); } catch (_) {}
                    this._walCloseFd = null;
                }
                throw err;
            } finally {
                this._loading = false;
            }
        }

        // 磁盘/混合模式: 目录存储（每表独立 JSql 文件，增量刷盘）
        if (this._dirMode) {
            try {
                this._initDirStore();
            } catch (err) {
                // R18-B3：目录模式 meta 解密/读取失败同样释放目录锁。
                try { this._releaseLock(); } catch (_) { /* 忽略清理失败 */ }
                throw err;
            }
        }
    }

    // ============================================================
    // 磁盘/混合存储（Redis 式: 内存缓存 + 异步刷盘 + LRU 驱逐）
    // ============================================================

    /**
     * audit11 B/06：构造期预检数据路径。父目录不存在则递归创建；
     * 创建/可写探针失败（EACCES / ENOTDIR 等）包装成带路径与修复建议的错误，
     * 指明检查目录权限、确认路径未被普通文件占用，或更换 filePath/dataDir。
     */
    _ensureWritablePath() {
        if (this._memoryMode || !this._filePath) return;
        const targetDir = this._dirMode ? this._filePath : path.dirname(this._filePath);
        const report = (e) => {
            const wrapped = new Error(
                `Data path '${this._filePath}' is not accessible (${e.code || e.errno || 'EIO'}): check directory permissions, ensure the parent path is not occupied by a regular file, or change the filePath/dataDir option.`
            );
            wrapped.code = e.code || 'EIO';
            wrapped.cause = e;
            throw wrapped;
        };
        try {
            fs.mkdirSync(targetDir, { recursive: true });
        } catch (e) { report(e); }
        try {
            const probe = path.join(targetDir, `.jsql-write-probe-${process.pid}`);
            fs.writeFileSync(probe, '');
            fs.unlinkSync(probe);
        } catch (e) { report(e); }
    }

    _initDirStore() {
        if (!this._filePath) throw new Error('hybrid/disk mode requires a directory path');
        // #449：目录模式同样要拿目录级文件锁（`<dir>.lock`），与 legacy 单文件模式一致；
        // 否则同目录两个实例可并存，后 flush 者用陈旧内存快照全量覆写，抹掉前者已提交行。
        // 崩溃残留锁按既有 30s 过期逻辑在 _acquireLock 内接管。
        this._acquireLock();
        fs.mkdirSync(this._filePath, { recursive: true });
        this._metaPath = path.join(this._filePath, 'meta.json');
        this._meta = { version: 1, tables: {} };
        try {
            if (fs.existsSync(this._metaPath)) {
                // #260：meta.json 在启用 encryptKey 时也是密文。
                // 格式：{"__enc":"v1","data":"<base64>"}；无密钥时按明文 JSON 读（兼容旧库）。
                const rawMeta = fs.readFileSync(this._metaPath, 'utf8');
                let parsed;
                let parseErr = null;
                try {
                    parsed = JSON.parse(rawMeta);
                } catch (e) {
                    parseErr = e;
                    parsed = null;
                }
                if (parsed && parsed.__enc === 'v1' && typeof parsed.data === 'string') {
                    if (!this._encryptKey) {
                        throw new Error('meta.json is encrypted but no encryptKey was provided');
                    }
                    const dec = crypto.createDecipheriv('aes-256-cbc', this._aesKey, Buffer.from(parsed.iv, 'base64'));
                    const plain = Buffer.concat([
                        dec.update(Buffer.from(parsed.data, 'base64')),
                        dec.final(),
                    ]).toString('utf8');
                    parsed = JSON.parse(plain);
                }
                // 明文 JSON 半写撕裂：解析失败必须走损坏兜底，不能静默落空注册表。
                if (parseErr) throw parseErr;
                // audit10 G9 #694：meta.json 格式版本护栏；高于当前支持版本走损坏兜底，
                // 无 formatVersion 字段的旧目录库按 legacy 回退登记。
                if (parsed && typeof parsed.formatVersion === 'number'
                    && parsed.formatVersion > FILE_FORMAT_VERSION) {
                    throw new Error(`meta.json uses unsupported format version ${parsed.formatVersion} (supported <= ${FILE_FORMAT_VERSION})`);
                }
                if (parsed && parsed.tables) {
                    this._fileFormat = parsed.formatVersion
                        ? { legacy: false, formatVersion: parsed.formatVersion }
                        : { legacy: true, formatVersion: 0 };
                    this._meta = parsed;
                    // 清洗 meta 中的 file 字段：拒绝绝对路径/.. 穿越，防恶意 meta.json 写任意位置
                    for (const name of Object.keys(this._meta.tables)) {
                        const meta = this._meta.tables[name];
                        if (meta && meta.file !== undefined) {
                            if (this._safeTableFile(meta.file) === null) {
                                delete this._meta.tables[name];
                            }
                        }
                    }
                }
            }
        } catch (e) {
            // #453：解析/解密失败不能静默清空注册表 —— 备份损坏文件、上报 error，
            // 并从目录下的 .jsql 文件重建表登记，避免数据块文件全部成孤儿。
            this._recoverMetaFromFiles(e);
        }
        // 目录模式：索引登记表 / SQL 视图定义随 meta.json 恢复（否则重启后
        // SHOW INDEX / DROP INDEX 失去显式索引身份，SQL 视图整批消失）。
        if (this._meta && typeof this._meta === 'object') {
            if (this._meta.indexRegistry) this._restoreIndexRegistry(this._meta.indexRegistry);
            if (this._meta.views) this._restoreSQLViews(this._meta.views);
        }
        for (const name of Object.keys(this._meta.tables)) {
            if (this[name] === undefined && !(name in this)) {
                Object.defineProperty(this, name, {
                    get: () => this._ensureTable(name) || this._tables[name],
                    enumerable: true,
                    configurable: true
                });
            }
        }
        // #259：目录模式（hybrid/disk）显式开启 wal:true 后，写入路径会往
        // `<dir>.wal` 追加并 fsync，但此前**从不回放** —— 只写不读，
        // 崩溃时尚未刷入 .jsql 的提交全部丢失。
        // 这里在启动时回放 WAL，把已 fsync 的提交恢复出来。
        if (this._walEnabled && this._walPath && fs.existsSync(this._walPath)) {
            try {
                this._recoverFromWAL();
            } catch (e) {
                // 回放失败不能静默：记录下来供 getWALInfo() 排障
                this._walReplaySummary = { replayed: 0, failed: 1, error: e.message, at: Date.now() };
                try { this._emit('error', e); } catch (_) { /* ignore */ }
            }
        }
        this._startMonitor();
    }

    _tableFile(name) {
        const meta = this._meta.tables[name];
        if (meta && meta.file) {
            const safe = this._safeTableFile(meta.file);
            if (safe) return path.join(this._filePath, safe);
        }
        return path.join(this._filePath, encodeURIComponent(name) + '.jsql');
    }

    _safeTableFile(file) {
        if (typeof file !== 'string' || file.length === 0) return null;
        if (path.isAbsolute(file)) return null;
        if (file.includes('/') || file.includes('\\')) return null;
        const base = path.basename(file);
        if (base !== file || base === '.' || base === '..') return null;
        if (file.includes('\0')) return null;
        return file;
    }

    _saveMeta() {
        if (!this._dirMode) return;
        try {
            // 以内存中的活表状态刷新 meta 里的 schema（含 __indexes__/__uniqueGroups__）：
            // CREATE/DROP INDEX、ALTER 改列等只改了 Table 内存态；此前 meta 一直保留
            // createTable 时的旧 schema，重启后非唯一显式索引静默丢失。
            for (const [name, table] of Object.entries(this._tables || {})) {
                if (!table || name === '__meta__' || !this._meta.tables[name]) continue;
                if (typeof table._persistedSchema === 'function') {
                    this._meta.tables[name].schema = table._persistedSchema();
                }
            }
            // 显式命名索引登记表与 SQL 视图定义随 meta.json 持久化。
            this._meta.indexRegistry = this._serializeIndexRegistry();
            const serializedViews = this._serializeSQLViews();
            if (serializedViews.length > 0) this._meta.views = serializedViews;
            else delete this._meta.views;
            // audit10 G9 #694：目录注册表写入独立格式版本号，读取侧据此做兼容判定。
            this._meta.formatVersion = FILE_FORMAT_VERSION;
            let payload;
            // #260：启用 encryptKey 时 meta.json 也落密文（表结构/字段名不外泄）
            if (this._encryptKey) {
                const iv = crypto.randomBytes(16);
                const cipher = crypto.createCipheriv('aes-256-cbc', this._aesKey, iv);
                const enc = Buffer.concat([
                    cipher.update(JSON.stringify(this._meta, null, 2), 'utf8'),
                    cipher.final(),
                ]);
                payload = JSON.stringify({
                    __enc: 'v1',
                    iv: iv.toString('base64'),
                    data: enc.toString('base64'),
                });
            } else {
                payload = JSON.stringify(this._meta, null, 2);
            }
            // #453：与 _writeFile 一致的原子写 —— 先写临时文件 + fsync，再 rename
            // 覆盖；崩溃只会留下旧 meta 或新 meta，不会出现写到一半的半份注册表。
            const tmp = this._metaPath + '.tmp';
            const fd = fs.openSync(tmp, 'w', 0o600);
            try {
                fs.writeFileSync(fd, payload, 'utf8');
                fs.fsyncSync(fd);
            } finally {
                fs.closeSync(fd);
            }
            fs.renameSync(tmp, this._metaPath);
        } catch (e) {
            // 忽略 meta 写入失败
        }
    }

    /**
     * #453：meta.json 解析/解密失败时的兜底。
     *
     * 此前 catch 直接把注册表重置为 `{version:1,tables:{}}` —— 表数据块
     * 文件还在，引擎却再也找不到表，全部变成孤儿文件，且无任何告警。
     * 这里：先备份损坏文件为 `meta.json.corrupt-<ts>`，再扫描目录下的
     * `.jsql` 文件重建登记，并通过 error 事件对外上报损坏原因。
     */
    _recoverMetaFromFiles(cause) {
        let backedUp = false;
        try {
            if (fs.existsSync(this._metaPath)) {
                const backup = this._metaPath + '.corrupt-' + Date.now();
                fs.copyFileSync(this._metaPath, backup);
                backedUp = true;
            }
        } catch (e) { /* 备份失败不阻断后续文件扫描 */ }
        this._meta = { version: 1, tables: {} };
        try {
            const files = fs.readdirSync(this._filePath);
            for (const file of files) {
                if (!file.endsWith('.jsql')) continue;
                if (!this._safeTableFile(file)) continue;
                const name = decodeURIComponent(file.slice(0, -5));
                // audit9 A9-D#7：从 .jsql 超级块读回内嵌的表结构（主键/类型/必填/唯一/默认值），
                // 不能一律置空 schema，否则恢复后列定义与约束全部丢失。
                let schema = {};
                try {
                    const fmt = new JSQLFormat(path.join(this._filePath, file), this._encryptKey);
                    fmt._open();
                    const entry = fmt.tables.get(name) || [...fmt.tables.values()][0];
                    if (entry && entry.schema) schema = entry.schema;
                    if (typeof fmt._close === 'function') fmt._close();
                } catch (e) { /* 读回 schema 失败则回退空对象，保留行数据 */ }
                this._meta.tables[name] = { file, schema };
            }
        } catch (e) { /* 目录扫描失败：保持空注册表 */ }
        const reason = cause && cause.message ? cause.message : String(cause);
        const restored = Object.keys(this._meta.tables);
        const err = new Error(
            `meta.json is corrupt (${reason}); rebuilt registry from ${restored.length} table file(s)` +
            (backedUp ? '' : '; corrupt file backup unavailable')
        );
        err.code = 'ER_META_CORRUPT';
        this._metaCorrupt = { error: err.message, code: err.code, at: Date.now(), restored };
        try { this._emit('error', err); } catch (_) { /* 监听器自身抛错不阻塞启动 */ }
        console.error('[jsql-neo] ' + err.message);
    }

    /**
     * 统一的「表不可用」错误。
     *
     * #262：区分「表不存在」与「表文件损坏」。损坏的表文件加载失败后，
     * 若一律报 ER_NO_SUCH_TABLE，运维看到的是「表没了」，而 meta.json 里
     * 明明还登记着它 —— 极易被误判为「数据被删」。现在报 ER_TABLE_CORRUPT
     * 并带上原始原因。
     */
    _noSuchTable(name) {
        const corrupt = this._corruptTables && this._corruptTables[name];
        if (corrupt) {
            const err = new Error(corrupt.message);
            err.code = corrupt.code || 'ER_TABLE_CORRUPT';
            err.errno = corrupt.errno || 1815;
            err.sqlState = corrupt.sqlState || 'HY000';
            err.cause = corrupt.cause;
            return err;
        }
        return createError('ER_NO_SUCH_TABLE', name);
    }

    _touchTable(name) {
        this._lastAccess[name] = Date.now();
    }

    _ensureTable(name) {
        if (this._tables[name]) return this._tables[name];
        if (!this._dirMode) return null;
        const meta = this._meta.tables[name];
        if (!meta) return null;
        const file = this._tableFile(name);
        if (!fs.existsSync(file)) {
            // audit9 A9-D#4：表文件缺失（崩溃/块丢失）与加载损坏同属不可用状态，
            // 必须记入 _corruptTables，否则 getTables()/hasTable() 报存在、查询才抛 1146，
            // 元数据与可查询状态自相矛盾。
            const missing = new Error(`Table '${name}' file is missing: ${file}`);
            missing.code = 'ER_NO_SUCH_TABLE';
            missing.errno = 1146;
            missing.sqlState = '42S02';
            this._corruptTables = this._corruptTables || {};
            this._corruptTables[name] = missing;
            return null;
        }
        try {
            const fmt = new JSQLFormat(file, this._encryptKey);
            fmt._open();
            const table = new Table(name, meta.schema, this);
            // 行级懒加载：只在内存里保留 {block, off}，被访问的行才读盘。
            const locators = fmt.scanLocators(name);
            if (locators.length > 0) {
                table._loadRowRefs(locators, (block, off) => fmt.readRowAt(block, off), fmt);
            } else {
                table._loadRows([]);
                fmt._close();
            }
            if (typeof table._clearDirtyRows === 'function') table._clearDirtyRows();
            this._tables[name] = table;
            if (this._versioning) this._versions[name] = [];
            this._touchTable(name);
            return table;
        } catch (e) {
            // #262：加载失败不能静默吞掉。
            // 此前 catch 里直接 return null —— 表文件损坏时表「从查询中消失」，
            // 而 meta.json 仍登记着它，getTables()/hasTable() 报存在、
            // count()/find() 全报缺表，形成自相矛盾的「幽灵表」且无任何告警。
            // 现在：记录损坏状态、发出 error 事件，并让后续查询明确报出损坏原因。
            const err = new Error(
                `Table '${name}' failed to load from '${file}': ${e.message}`
            );
            err.code = 'ER_TABLE_CORRUPT';
            err.errno = 1815;
            err.sqlState = 'HY000';
            err.cause = e;
            this._corruptTables = this._corruptTables || {};
            this._corruptTables[name] = err;
            try { this._emit('error', err); } catch (_) { /* 监听器自身抛错不影响主流程 */ }
            return null;
        }
    }

    _markDirty(name) {
        // #181：SQL 写路径（updateById/removeByIds 等）不经过 Table.update/remove，
        // 统一在这里让列存派生缓存失效，避免后续 SELECT 读到旧快照。
        const table = name && this._tables ? this._tables[name] : null;
        if (table && typeof table._invalidateColumnar === 'function') table._invalidateColumnar();
        if (!this._dirMode) {
            // audit9 A9-D#6：legacy 单文件模式（.jsql/.json）关闭 WAL 后，autocommit
            // 写入不能只置脏而不排保存——否则不 close 即崩溃重开，已提交行与表结构全丢。
            // 走 _markDirtyLegacy：autoSave 默认 true、autoSaveInterval=0 每次写立即存。
            // 活动事务内只置脏：未提交行不能进快照（与旧路径一致，由 commit/rollback 结算）。
            this._dirty = true;
            if (!this.hasActiveTx()) this._markDirtyLegacy();
            return;
        }
        this._touchTable(name);
        this._dirtyTables.add(name);
        this._scheduleFlush();
    }

    _scheduleFlush() {
        if (this._flushTimer) return;
        if (this._flushInterval <= 0) {
            this._flushTimer = setImmediate(() => {
                this._flushTimer = null;
                try { this._flushDirty(); } catch (e) { this._emit('error', e); }
            });
            return;
        }
        this._flushTimer = setTimeout(() => {
            this._flushTimer = null;
            try { this._flushDirty(); } catch (e) { this._emit('error', e); }
        }, this._flushInterval);
        if (this._flushTimer.unref) this._flushTimer.unref();
    }

    _flushDirty() {
        if (!this._dirMode || this._dirtyTables.size === 0) return;
        const names = [...this._dirtyTables];
        for (const name of names) {
            try {
                this._flushTableDelta(name);
                this._dirtyTables.delete(name);
            } catch (e) {
                // 保留脏标记，下次 flush 重试；错误对外传播而非静默
                this._emit('error', e);
            }
        }
        this._saveMeta();
    }

    /**
     * 行级刷盘：只把本表变更过的行追加到表文件，不再整表重写。
     * 无主键表、truncate、schema 变更、回滚等场景退化为全量重写。
     */
    _flushTableDelta(name) {
        const table = this._tables[name];
        if (!table) return;
        // live 大表首次达到阈值时走一次全量写，借机挂上行级 rowCache；
        // 之后 delta 写入会照常更新行定位符。
        if (this._dirMode && !table._rowCache && table._rows.length >= ROW_CACHE_MIN_ROWS) {
            this._flushTable(name);
            return;
        }
        const dirty = typeof table._peekDirtyRows === 'function'
            ? table._peekDirtyRows()
            : { all: true, upserts: [], deletes: [] };

        if (dirty.all) {
            this._flushTable(name);
            return;
        }
        if (dirty.upserts.length === 0 && dirty.deletes.length === 0) {
            table._clearDirtyRows();
            return;
        }

        const meta = this._meta.tables[name];
        const file = meta && meta.file ? meta.file : encodeURIComponent(name) + '.jsql';
        const fmt = new JSQLFormat(path.join(this._filePath, file), this._encryptKey);
        let appendBlocks = 0;
        try {
            const written = fmt.writeRows(name, table._persistedSchema(), dirty.upserts, dirty.deletes, table._primaryKey);
            appendBlocks = fmt.nBlocks;
            const prevMeta = this._meta.tables[name] || {};
            this._meta.tables[name] = { ...prevMeta, file, schema: table._persistedSchema() };
            if (typeof table._applyFlushedLocators === 'function') {
                if (written && written.length === dirty.upserts.length) {
                    table._applyFlushedLocators(dirty.upserts, written);
                } else {
                    // 退化成整表写入时行位置全部变化，重建定位符
                    table._resetRowLocators(fmt.scanLocators(name));
                }
            }
            table._clearDirtyRows();
        } finally {
            fmt._close();
        }

        // 空洞块过多时回收：阈值取「行数 2 倍 + 64」，超过则整表重写一次。
        if (appendBlocks > Math.max(64, table._rows.length * 2 + 64)) {
            this._flushTable(name);
        }
    }

    _flushTable(name) {
        const table = this._tables[name];
        if (!table) return;
        const meta = this._meta.tables[name];
        let file = meta && meta.file ? meta.file : encodeURIComponent(name) + '.jsql';
        const fmt = new JSQLFormat(path.join(this._filePath, file), this._encryptKey);
        let keepHandleOpen = false;
        try {
            const pkField = Object.keys(table._schema).find(f => table._schema[f].primaryKey) || null;
            fmt.writeTable(name, table._persistedSchema(), table._rows, pkField);
            const prevMetaFull = this._meta.tables[name] || {};
            this._meta.tables[name] = { ...prevMetaFull, file, schema: table._persistedSchema() };
            // live 大表首次全量写完后挂上行级 LRU，让后续内存淘汰按行回退。
            if (this._dirMode && !table._rowCache && table._rows.length >= ROW_CACHE_MIN_ROWS) {
                const locators = fmt.scanLocators(name);
                if (locators.length > 0) {
                    table._loadRowRefs(locators, (block, off) => fmt.readRowAt(block, off), fmt);
                    keepHandleOpen = true;
                }
            }
            // 整表重写改变了每一行的物理位置，用新文件的定位符重置缓存
            if (!keepHandleOpen && typeof table._resetRowLocators === 'function') {
                table._resetRowLocators(fmt.scanLocators(name));
            }
            if (typeof table._clearDirtyRows === 'function') table._clearDirtyRows();
        } finally {
            if (!keepHandleOpen) fmt._close();
        }
    }

    _startMonitor() {
        if (this._monitorTimer) return;
        this._monitorTimer = setInterval(() => {
            try { this._checkMemory(); } catch (e) { this._emit('error', { kind: 'checkMemory', error: e }); }
        }, this._evictInterval);
        if (this._monitorTimer.unref) this._monitorTimer.unref();
    }

    _checkMemory() {
        const total = os.totalmem();
        if (!total) return;
        const budget = total - this._memReserve;
        if (budget <= 0) return;
        const rss = process.memoryUsage().rss;
        if (rss <= budget) return;
        this._evictTables(budget);
    }

    _evictTables(budget) {
        const candidates = Object.keys(this._tables)
            .filter(n => n !== '__meta__' && !this._versioning && this._meta.tables[n]);
        candidates.sort((a, b) => (this._lastAccess[a] || 0) - (this._lastAccess[b] || 0));

        // 先做行级 LRU 淘汰：把冷行回退成磁盘定位符，表结构与索引保持不变。
        // 这一步只在两次同步操作之间触发（定时器回调），不会打断正在进行的查询。
        for (const name of candidates) {
            if (budget !== undefined && process.memoryUsage().rss <= budget) break;
            const table = this._tables[name];
            if (table && typeof table._evictRows === 'function' && table._rowCache) {
                table._evictRows(Infinity);
            }
        }

        // 仍超预算时才整表卸载。
        for (const name of candidates) {
            if (budget !== undefined && process.memoryUsage().rss <= budget) break;
            const table = this._tables[name];
            if (table && table._rowCache) continue;   // 行级淘汰已足够，保留表对象
            try { this._flushTableDelta(name); } catch (e) { continue; }
            delete this._tables[name];
            delete this[name];
            this._dirtyTables.delete(name);
        }
        this._saveMeta();
    }

    // ============================================================
    // 文件锁
    // ============================================================

    _acquireLock() {
        if (!this._fileLockEnabled) return;
        try {
            // 原子创建锁文件：'wx' 模式在文件存在时立即抛错，无需 TOCTOU 两步检查
            this._lockFd = fs.openSync(this._lockPath, 'wx');
            fs.writeSync(this._lockFd, String(process.pid), null, 'utf8');
            fs.fsyncSync(this._lockFd);
        } catch (e) {
            if (e.code === 'EEXIST') {
                try {
                    const lockTime = fs.statSync(this._lockPath).mtimeMs;
                    // #550：SIGKILL 后锁文件残留且 mtime 仍然很新；回读锁内 PID
                    // 做存活探测，持锁进程已退出（或 PID 无效）时立即接管，
                    // 不必等满 30 秒陈旧阈值才能重开。
                    let holderPid = null;
                    try {
                        const raw = fs.readFileSync(this._lockPath, 'utf8').trim();
                        if (/^\d+$/.test(raw)) holderPid = Number(raw);
                    } catch (_) { /* 锁文件短暂不可读：按无有效持有者处理 */ }
                    let holderAlive = false;
                    if (holderPid !== null && holderPid > 0) {
                        try { process.kill(holderPid, 0); holderAlive = true; }
                        catch (pe) { holderAlive = (pe.code === 'EPERM'); }
                    }
                    if (Date.now() - lockTime > 30000 || !holderAlive) {
                        fs.unlinkSync(this._lockPath);
                        this._lockFd = fs.openSync(this._lockPath, 'wx');
                        fs.writeSync(this._lockFd, String(process.pid), null, 'utf8');
                        fs.fsyncSync(this._lockFd);
                        return;
                    }
                } catch (_) { /* ignore */ }
                throw createError('ER_LOCK_WAIT_TIMEOUT', 'Database is locked by another process');
            }
            // 权限不足等，降级为无锁模式
            this._fileLockEnabled = false;
            this._lockFd = null;
        }
    }

    _releaseLock() {
        if (!this._fileLockEnabled || !this._lockFd) return;
        const fd = this._lockFd;
        this._lockFd = null;
        try {
            if (fs.existsSync(this._lockPath)) {
                fs.unlinkSync(this._lockPath);
            }
        } catch (e) {
            // 忽略
        }
        // 必须 closeSync：不关 fd 的话，Windows 上被 unlink 的锁文件停留在
        // delete-pending（目录项残留，任何后续 rmSync/lstat 都 EPERM，Node 18/20
        // 的 CI 因此整片挂掉）；POSIX 上则每次 open/close 泄漏一枚 fd。
        try { fs.closeSync(fd); } catch (_) { /* 已关闭 / 句柄失效 */ }
    }

    // ============================================================
    // WAL（Write-Ahead Logging）
    // ============================================================

    /**
     * 写入 WAL 日志
     *
     * 采用 append-only（每行一条 JSON）而非全量重写：
     * 全量重写会让日志写入本身成为 O(n²)，且中途崩溃会损坏整个日志文件。
     * append-only 下崩溃最多丢失最后一行（已 fsync 过的行不会丢）。
     */
    _walWrite(op) {
        if (!this._walEnabled || this._loading) return;
        // #446：活动事务内产生的写入打上事务标签，回放时按 commit 帧判定是否可见。
        if (op.tx === undefined) {
            const tag = this._currentTxTag();
            if (tag !== null) op.tx = tag;
        }
        const entry = {
            ...op,
            timestamp: Date.now(),
            sequence: this._walOps.length + 1
        };
        this._walOps.push(entry);
        this._walOpCount++;
        // 恢复过程中重放操作不能再次写 WAL，否则会无限增长
        if (this._walReplaying) return;
        this._flushWAL();
        this._maybeCheckpointWAL();
    }

    /**
     * 记录「写入后的行」：有主键时按主键幂等 upsert，无主键时退化为整表镜像。
     * 这样任何写入都立刻落到 WAL，崩溃后按序回放即可恢复。
     */
    _walLogUpsert(tableName, rows) {
        if (!this._walEnabled || this._walReplaying || this._loading) return;
        const t = this._tables[tableName];
        if (!t || !Array.isArray(rows) || rows.length === 0) return;
        if (t._primaryKey) {
            const pk = t._primaryKey;
            // 不复制行对象：WAL 在本次调用内同步序列化落盘，
            // 批量插入几十万行时浅拷贝本身就是一笔可观开销。
            const out = rows.filter(r => r && r[pk] !== undefined && r[pk] !== null);
            if (out.length === 0) return;
            this._walWrite({ op: 'upsertRows', table: tableName, pk, rows: out });
        } else if (Array.isArray(t._primaryKeys) && t._primaryKeys.length > 1) {
            // 复合主键：按主键列元组幂等 upsert，回放时按元组覆盖（audit7 H1-4）。
            const cols = t._primaryKeys;
            const out = rows.filter(r => r && cols.every(c => r[c] !== undefined && r[c] !== null));
            if (out.length === 0) return;
            this._walWrite({ op: 'upsertRows', table: tableName, pk: cols.slice(), rows: out });
        } else {
            // 无主键表此前退化成「每次批量插入都写整表镜像」——100 万行会写出几百 MB 的 O(n²) 日志。
            // 改为只追加本批新增行（append-only），回放时顺序 push 即可。
            this._walWrite({ op: 'insert', table: tableName, rows });
        }
    }

    /** 记录删除：有主键时只记主键列表，无主键时记录整表镜像。 */
    _walLogRemove(tableName, removedRows) {
        if (!this._walEnabled || this._walReplaying || this._loading) return;
        const t = this._tables[tableName];
        if (!t) return;
        if (t._primaryKey && Array.isArray(removedRows) && removedRows.length) {
            const pk = t._primaryKey;
            const ids = removedRows.map(r => r && r[pk]).filter(v => v !== undefined && v !== null);
            if (ids.length) {
                this._walWrite({ op: 'removeRows', table: tableName, pk, ids });
                return;
            }
        }
        this._walLogReplaceTable(tableName);
    }

    /** 无主键表 / truncate / 结构变化：写入该表的完整行镜像。 */
    _walLogReplaceTable(tableName) {
        if (!this._walEnabled || this._walReplaying || this._loading) return;
        const t = this._tables[tableName];
        if (!t) return;
        this._walWrite({ op: 'replaceTable', table: tableName, rows: t._rows });
    }

    /**
     * WAL 增长到阈值后自动做一次快照检查点，避免日志无限膨胀。
     * 事务进行中不检查点，否则未提交的数据会进入快照。
     */
    _maybeCheckpointWAL() {
        if (!this._walEnabled || this._walCheckpointScheduled) return;
        if (this._walCheckpointOps <= 0 || this._walOpCount < this._walCheckpointOps) return;
        if (this._loading || this._walReplaying || this.hasActiveTx()) return;
        this._walCheckpointScheduled = true;
        const run = () => {
            this._walCheckpointScheduled = false;
            if (this._loading || this._walReplaying || this.hasActiveTx()) return;
            try {
                this.save();
            } catch (e) {
                // 快照失败时保留 WAL，数据仍可恢复
            }
        };
        if (typeof setImmediate === 'function') setImmediate(run);
        else setTimeout(run, 0);
    }

    /**
     * 将新增的 WAL 记录追加到磁盘（append-only）
     *
     * 性能设计（此前单条写入 ~1k/s 的根因）：
     *   1. 常驻追加句柄 —— 不再每次 open()/close()
     *   2. 一次 write() 批量写出所有待落盘记录（批次内 JSONL 拼接）
     *   3. fsync 合并到 walSyncInterval 时间窗口 —— write() 已完成，进程崩溃不丢；
     *      只是把「每条一次磁盘刷写」摊薄成「窗口内一次」
     */
    _flushWAL() {
        if (!this._walEnabled || !this._walPath || this._walOps.length === 0) return;
        // 只追加尚未落盘的记录
        const pending = this._walOps.slice(this._walFlushedCount);
        if (pending.length === 0) return;
        try {
            // 路径变化（或句柄已失效）时必须重开：否则会继续写旧 inode。
            if (this._walFd !== null && this._walFdPath !== this._walPath) this._walCloseFd();
            if (!this._walDirReady) {
                const dir = path.dirname(this._walPath);
                if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
                this._walDirReady = true;
            }
            let payload = '';
            for (let i = 0; i < pending.length; i++) {
                payload += bigintJson.stringify(pending[i]) + '\n';
            }
            if (this._walFd === null) {
                this._walFd = fs.openSync(this._walPath, 'a', 0o600);
                this._walFdPath = this._walPath;
            }
            const buf = Buffer.from(payload, 'utf8');
            let offset = 0;
            while (offset < buf.length) {
                offset += fs.writeSync(this._walFd, buf, offset, buf.length - offset);
            }
            this._walFlushedCount = this._walOps.length;
            this._walError = null;
            this._walNeedsSync = true;
            this._scheduleWALSync();
        } catch (e) {
            // #263：WAL 追加失败不能静默吞掉。
            // WAL 是崩溃安全的前提（README 承诺「kill -9 不会丢已提交的写入」）：
            // 磁盘满 / 权限不足 / inode 耗尽时若继续返回成功，
            // 进程崩溃后这批提交就彻底丢失，且事后没有任何线索。
            // 现在至少通过 error 事件暴露出来（与 _flushDirty 的处理一致），
            // 并记入 _walError 供上层查询。
            this._walError = e;
            this._walCloseFd();
            try { this._emit('error', e); } catch (_) { /* 事件监听器自身抛错不影响主流程 */ }
        }
    }

    /**
     * 按 walSyncInterval 合并 fsync：
     *   - 0   → 立即同步（最严格，等价旧行为）
     *   - >0  → 窗口内只 fsync 一次；窗口内已 write() 的记录在进程崩溃后仍可从页缓存恢复
     */
    _scheduleWALSync() {
        if (!this._walNeedsSync) return;
        if (this._walSyncInterval <= 0) {
            this._syncWAL();
            return;
        }
        if (this._walSyncTimer) return;
        this._walSyncTimer = setTimeout(() => {
            this._walSyncTimer = null;
            this._syncWAL();
        }, this._walSyncInterval);
        // 不能让合并窗口的定时器把进程挂住
        if (this._walSyncTimer && this._walSyncTimer.unref) this._walSyncTimer.unref();
    }

    /** 立即 fsync 尚未落盘刷写的 WAL 数据（幂等）。 */
    _syncWAL() {
        if (!this._walNeedsSync) return;
        if (this._walFd === null) { this._walNeedsSync = false; return; }
        try {
            fs.fsyncSync(this._walFd);
            this._walNeedsSync = false;
        } catch (e) {
            this._walError = e;
            try { this._emit('error', e); } catch (_) { /* ignore */ }
        }
    }

    /** 关闭常驻 WAL 句柄：先补齐 fsync，再关句柄并复位状态。 */
    _walCloseFd() {
        if (this._walSyncTimer) {
            clearTimeout(this._walSyncTimer);
            this._walSyncTimer = null;
        }
        this._syncWAL();
        if (this._walFd !== null) {
            try { fs.closeSync(this._walFd); } catch (e) { /* 已关闭 / 句柄失效 */ }
            this._walFd = null;
            this._walFdPath = null;
        }
        this._walDirReady = false;
    }

    /**
     * 检查点：数据已由 save() 完整落盘，清空 WAL
     *
     * 只在 save() 成功写完快照之后调用。若快照写入失败则不检查点，
     * 保证 WAL 里的记录仍可用于恢复。
     */
    _checkpoint() {
        if (!this._walEnabled) return;
        // 必须先把常驻句柄里的数据 fsync 并关闭，否则 unlink 后该句柄
        // 仍持有旧 inode，后续写入会落到一个「已被删除」的文件里而静默丢失。
        this._walCloseFd();
        this._walOps = [];
        this._walFlushedCount = 0;
        this._walOpCount = 0;
        try {
            if (this._walPath && fs.existsSync(this._walPath)) {
                fs.unlinkSync(this._walPath);
            }
        } catch (e) {
            // 忽略
        }
    }

    /**
     * 崩溃恢复：重放 WAL 中尚未被快照覆盖的操作
     *
     * 历史问题（6.3.3 及以前）：本函数直接 `fs.unlinkSync` 删除 WAL，
     * 完全没有回放，导致「WAL / 崩溃恢复」是虚假宣传 —— 实测开启 wal:true
     * 后 kill -9 丢数据，重开连表都不存在。现在真正回放。
     *
     * 日志格式为 append-only JSONL；最后一行可能在崩溃时写半，
     * 因此解析时逐行 try/catch，坏行直接丢弃（它必然是未完成的那条）。
     */
    /**
     * #237：快照损坏时 WAL 里可能只有行数据、没有建表记录。
     * 从行值推断一个最小 schema，让 WAL 能重放而不是因「表不存在」全部失败。
     *
     * audit7 H6-49：
     *  - 全 NULL / undefined 列不再从推断 schema 中消失，保留为可空 string 列；
     *  - 同一列出现混合类型时按兼容类型放宽（integer/number 互通；其余跨类
     *    退化为 string），不再按首行值定型后把后续异类值原样塞进定型列。
     */
    _inferWalSchema(rows, pkField) {
        const defs = {};
        const observed = {};
        const kindOf = (value) => {
            if (value === null || value === undefined) return null;
            if (typeof value === 'bigint') return 'bigint';
            if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number';
            if (typeof value === 'boolean') return 'boolean';
            if (Array.isArray(value)) return 'array';
            if (value instanceof Date) return 'datetime';
            if (typeof value === 'object') return 'object';
            return 'string';
        };
        for (const row of rows || []) {
            if (!row || typeof row !== 'object') continue;
            for (const [field, value] of Object.entries(row)) {
                if (!defs[field]) defs[field] = { type: 'string' };
                const k = kindOf(value);
                if (!k) continue;
                if (!observed[field]) observed[field] = new Set();
                observed[field].add(k);
            }
        }
        for (const field of Object.keys(defs)) {
            const ks = observed[field];
            if (!ks || ks.size === 0) continue; // 全 NULL 列：保留 string 可空列
            if (ks.size === 1) { defs[field].type = [...ks][0]; continue; }
            const numeric = [...ks].every(k => k === 'integer' || k === 'number' || k === 'bigint');
            if (numeric) {
                // 混合整数/大整数时保留最宽口径 bigint，避免 >2^53 整数被退化成 string
                defs[field].type = ks.has('bigint') ? 'bigint' : (ks.has('number') ? 'number' : 'integer');
            } else {
                defs[field].type = 'string';
            }
        }
        // 帧里携带的主键列至少可判定为主键；整数主键顺带保留自增口径。
        if (pkField && defs[pkField]) {
            defs[pkField].primaryKey = true;
            if (defs[pkField].type === 'integer' || defs[pkField].type === 'bigint') {
                defs[pkField].autoIncrement = true;
            }
        }
        return defs;
    }

    /**
     * audit7 H6-47：整表替换（restore / import）时只保留目标 schema 内声明的
     * 列；schema 外的幽灵字段不得进入存储行（与 migrate CSV/JSON 导入的
     * #454 白名单投影口径一致）。下划线开头的内部行标记（_deleted 等）保留。
     */
    _filterRowsToSchema(table, rows) {
        const schema = table && table._schema;
        const cols = schema ? Object.keys(schema) : null;
        if (!cols || cols.length === 0 || !Array.isArray(rows)) return rows;
        const keep = new Set(cols);
        return rows.map(row => {
            if (!row || typeof row !== 'object' || Array.isArray(row)) return row;
            const out = {};
            for (const k of Object.keys(row)) {
                if (keep.has(k) || k.startsWith('_')) out[k] = row[k];
            }
            return out;
        });
    }

    /**
     * WAL 回放时定位目标表（#259）。
     *
     * 目录模式（hybrid/disk）的表是**懒加载**的：meta.json 里登记了表名，
     * 但 `this._tables` 里要等第一次访问才通过 _ensureTable 加载。
     * 回放直接取 `this._tables[op.table]` 会拿到 undefined，
     * 于是 WAL 里的行被写进一个凭空新建的空表（原表数据被覆盖）。
     * 这里统一走 _ensureTable，把已存在的表真正加载出来。
     */
    _walTargetTable(name) {
        if (!name) return null;
        if (this._tables[name]) return this._tables[name];
        if (this._dirMode && this._meta && this._meta.tables && this._meta.tables[name]) {
            const loaded = this._ensureTable(name);
            if (loaded) return loaded;
        }
        return null;
    }

    _recoverFromWAL() {
        if (!this._walEnabled || !this._walPath || !fs.existsSync(this._walPath)) return;

        let raw;
        try {
            raw = fs.readFileSync(this._walPath, 'utf8');
        } catch (e) {
            return;
        }
        if (!raw || !raw.trim()) {
            this._checkpoint();
            return;
        }

        // 兼容 6.3.3 及以前的旧格式：整个 WAL 是一个 JSON 数组（单行）。
        // 6.3.4 起改为 append-only JSONL（每行一条）。此处按形状识别并归一化，
        // 否则升级后用户遗留的旧 WAL 会被静默丢弃。
        let ops = [];
        let droppedLines = 0;   // audit10 G9 #695：无法解析的截断/半写/损坏尾帧计数
        const trimmed = raw.trim();
        if (trimmed.startsWith('[')) {
            try {
                const parsed = bigintJson.parse(trimmed);
                if (Array.isArray(parsed)) {
                    ops = parsed.filter(o => o && typeof o.op === 'string');
                }
            } catch (e) {
                // 落到下面的 JSONL 解析
            }
        }
        if (ops.length === 0) {
            for (const line of raw.split('\n')) {
                const t = line.trim();
                if (!t) continue;
                try {
                    const o = bigintJson.parse(t);
                    if (o && typeof o.op === 'string') ops.push(o);
                    else droppedLines++;
                } catch (e) {
                    // 崩溃时写半的尾行：计入丢弃帧，不能静默吞掉（#695）
                    droppedLines++;
                }
            }
        }
        if (ops.length === 0) {
            // 无任何有效帧但存在坏行：尾帧被截断/半写，必须留下可见告警与摘要，
            // 不能零有效帧路径直接 checkpoint 清空 WAL。
            if (droppedLines > 0) {
                this._walReplaySummary = { replayed: 0, failed: 0, droppedLines, truncatedTail: true, at: Date.now() };
                const warn = new Error(
                    `WAL '${this._walPath}' contains ${droppedLines} unparseable/truncated frame(s); ` +
                    'discarded during recovery — recently committed writes may be lost.'
                );
                warn.code = 'ER_WAL_TRUNCATED';
                try { this._emit('error', warn); } catch (_) { /* 监听器异常不阻塞恢复 */ }
                console.error('[jsql-neo] ' + warn.message);
                if (!this._recoveryReport) this._recoveryReport = { source: 'snapshot', warnings: [], at: Date.now() };
                this._recoveryReport.walTruncated = true;
                this._recoveryReport.droppedLines = droppedLines;
                this._recoveryReport.partial = true;
                this._recoveryReport.warnings.push(warn.message);
            }
            this._checkpoint();
            return;
        }

        this._walReplaying = true;
        let replayed = 0, failed = 0;
        // #446：按事务帧聚合回放。先扫描出所有带 commit 帧的事务标签；
        // 缺少 commit 帧（崩溃时未闭合）的事务，其行变更在恢复时整体丢弃，
        // 保证 kill -9 后未提交的脏写不会随 WAL 回放复活。
        const committedTx = new Set();
        for (const op of ops) {
            if (op.op === 'commit' && op.tx !== undefined && op.tx !== null) {
                committedTx.add(String(op.tx));
            }
        }
        // 已写 rollback 帧的事务标签同样排除：其数据帧即使被后续同标签 commit 帧放行，
        // 也不得在回放时复活（门禁不能只认 commit 标签）。
        const rolledBackTx = new Set();
        for (const op of ops) {
            if (op.op === 'rollback' && op.tx !== undefined && op.tx !== null) {
                rolledBackTx.add(String(op.tx));
            }
        }
        const TX_MARKERS = new Set(['begin', 'commit', 'rollback', 'rollbackTo', 'savepoint', 'undo', 'restore', 'import']);
        const DATA_OPS = new Set(['insert', 'update', 'remove', 'upsertRows', 'removeRows', 'replaceTable']);
        // DDL 帧同样受事务闸门约束：#446 只给数据帧加了 commit 判定，
        // 未提交事务里的 createTable/dropTable/renameTable 此前被无条件回放（audit7 H1-1）。
        const DDL_OPS = new Set(['createTable', 'dropTable', 'renameTable']);
        try {
            // 逐条按 sequence 顺序回放，保证 insert→update→remove 的相对次序。
            // insert 不走 _loadRows()（那是整体替换语义），而是直接 push 到 _rows，
            // 再在末尾统一重建索引；否则逐条回放会互相覆盖。
            const touched = new Set();
            // 回放热路径：按表缓存 pk -> 行下标，避免逐行 findIndex 造成 O(n²)。
            // 一次 20 万行的批量 upsert 回放在旧实现里会退化成 400 亿次比较（几乎等于挂死）。
            const replayIdx = new Map(); // table -> Map(pkField -> Map(pkKey -> rowIndex))
            const pkKeyOf = (v) => typeof v + ':' + String(v);
            const rowKeyOf = (row, cols) => cols.map(c => pkKeyOf(row[c])).join('\u001f');
            const idxMapOf = (t, pk) => {
                const cols = Array.isArray(pk) ? pk : [pk];
                const key = cols.join('\u001f');
                let byField = replayIdx.get(t);
                if (!byField) { byField = new Map(); replayIdx.set(t, byField); }
                let m = byField.get(key);
                if (!m) {
                    m = new Map();
                    for (let i = 0; i < t._rows.length; i++) {
                        const row = t._rows[i];
                        if (row && cols.every(c => row[c] !== undefined && row[c] !== null)) {
                            m.set(rowKeyOf(row, cols), i);
                        }
                    }
                    byField.set(key, m);
                }
                return m;
            };
            const invalidateIdx = (t) => { replayIdx.delete(t); };
            for (const op of ops) {
                try {
                    // 事务标记帧本身不改数据状态，回放时跳过。
                    if (TX_MARKERS.has(op.op)) continue;
                    // 未闭合事务的行变更 / DDL：整批丢弃，不落可见状态。
                    if ((DATA_OPS.has(op.op) || DDL_OPS.has(op.op)) && op.tx !== undefined && op.tx !== null
                        && (!committedTx.has(String(op.tx)) || rolledBackTx.has(String(op.tx)))) continue;
                    switch (op.op) {
                        case 'insert': {
                            // #259：目录模式下表是懒加载的（_tables 里可能还没有），
                            // 回放前必须先把它加载出来，否则 WAL 里的行会落到一个
                            // 凭空新建的空表上。
                            let t = op.table && this._walTargetTable(op.table);
                            if (!t && op.table && Array.isArray(op.rows) && op.rows.length > 0) {
                                this._createTableSync(op.table, this._inferWalSchema(op.rows, op.pk || null));
                                t = this._tables[op.table];
                            }
                            if (!t || !Array.isArray(op.rows) || op.rows.length === 0) { failed++; break; }
                            const pk = t._primaryKey;
                            // 复合主键表没有单列 _primaryKey，用主键列元组做幂等覆盖（audit7 H1-4）。
                            const cols = pk ? [pk] : (Array.isArray(t._primaryKeys) && t._primaryKeys.length > 1 ? t._primaryKeys : null);
                            const idm = cols ? idxMapOf(t, cols) : null;
                            for (const __e of op.rows) {
                                if (!__e) continue;
                                // 幂等：快照已包含该行时覆盖而不是重复插入
                                if (idm && cols.every(c => __e[c] !== undefined && __e[c] !== null)) {
                                    const k = rowKeyOf(__e, cols);
                                    const ai = idm.get(k);
                                    if (ai !== undefined) { t._rows[ai] = __e; continue; }
                                    idm.set(k, t._rows.length);
                                }
                                t._rows.push(__e);
                            }
                            touched.add(t);
                            replayed++;
                            break;
                        }
                        case 'upsertRows': {
                            // #259：同上 —— 目录模式先加载已存在的表
                            let t = op.table && this._walTargetTable(op.table);
                            if (!t && op.table && Array.isArray(op.rows) && op.rows.length > 0) {
                                this._createTableSync(op.table, this._inferWalSchema(op.rows, op.pk || null));
                                t = this._tables[op.table];
                            }
                            if (!t || !op.pk || !Array.isArray(op.rows)) { failed++; break; }
                            const cols = Array.isArray(op.pk) ? op.pk : [op.pk];
                            const idm = idxMapOf(t, cols);
                            for (const __r of op.rows) {
                                if (!__r || typeof __r !== 'object') continue;
                                const k = rowKeyOf(__r, cols);
                                const ai = idm.get(k);
                                if (ai !== undefined) {
                                    t._rows[ai] = { ...__r };
                                } else {
                                    idm.set(k, t._rows.length);
                                    t._rows.push({ ...__r });
                                }
                            }
                            touched.add(t);
                            replayed++;
                            break;
                        }
                        case 'removeRows': {
                            const t = op.table && this._walTargetTable(op.table);
                            if (!t || !op.pk || !Array.isArray(op.ids)) { failed++; break; }
                            const gone = new Set(op.ids.map(String));
                            t._rows = t._rows.filter(r => !r || !gone.has(String(r[op.pk])));
                            invalidateIdx(t);
                            touched.add(t);
                            replayed++;
                            break;
                        }
                        case 'replaceTable': {
                            let t = op.table && this._walTargetTable(op.table);
                            if (!t && op.table && Array.isArray(op.rows) && op.rows.length > 0) {
                                this._createTableSync(op.table, this._inferWalSchema(op.rows, op.pk || null));
                                t = this._tables[op.table];
                            }
                            if (!t || !Array.isArray(op.rows)) { failed++; break; }
                            t._rows = op.rows.map(r => ({ ...r }));
                            invalidateIdx(t);
                            touched.add(t);
                            replayed++;
                            break;
                        }
                        case 'update': {
                            const t = this._walTargetTable(op.table);
                            if (!t || !op.pk || op.row === undefined) { failed++; break; }
                            const cur = t._rows.find(r => r[op.pk] === op.id);
                            if (!cur) { failed++; break; }
                            Object.assign(cur, op.row);
                            touched.add(t);
                            replayed++;
                            break;
                        }
                        case 'remove': {
                            const t = this._walTargetTable(op.table);
                            if (!t || !op.pk) { failed++; break; }
                            const before = t._rows.length;
                            t._rows = t._rows.filter(r => r[op.pk] !== op.id);
                            invalidateIdx(t);
                            if (t._rows.length === before) { failed++; break; }
                            touched.add(t);
                            replayed++;
                            break;
                        }
                        default:
                            if (this._replayWalOp(op)) replayed++;
                            else failed++;
                    }
                } catch (e) {
                    failed++;
                }
            }
            // 重建受影响表的索引与自增计数
            for (const t of touched) {
                if (typeof t._rebuildPKIndex === 'function') t._rebuildPKIndex();
                if (typeof t._rebuildAllBTrees === 'function') t._rebuildAllBTrees();
                for (const field of Object.keys(t._indexes || {})) t.createIndex(field);
                if (typeof t._markAllRowsDirty === 'function') t._markAllRowsDirty();
                if (t._autoIncrementField) {
                    for (const row of t._rows) {
                        const v = row[t._autoIncrementField];
                        if (typeof v === 'number' && v > t._autoIncrement) t._autoIncrement = v;
                    }
                }
            }
        } finally {
            this._walReplaying = false;
        }

        // 记录回放结果供 getWALInfo() / 排障使用，不打断启动流程
        if (replayed > 0 || failed > 0 || droppedLines > 0) {
            this._walReplaySummary = { replayed, failed, droppedLines, at: Date.now() };
            if (droppedLines > 0) {
                const warn = new Error(
                    `WAL '${this._walPath}': ${droppedLines} frame(s) could not be parsed and were discarded; recently committed writes may be lost.`
                );
                warn.code = 'ER_WAL_TRUNCATED';
                try { this._emit('error', warn); } catch (_) { /* 监听器异常不阻塞恢复 */ }
                if (!this._recoveryReport) this._recoveryReport = { source: 'snapshot', warnings: [], at: Date.now() };
                this._recoveryReport.walTruncated = true;
                this._recoveryReport.droppedLines = droppedLines;
                this._recoveryReport.partial = true;
                this._recoveryReport.warnings.push(warn.message);
            }
        }

        // 回放后的状态已合并进内存。
        // 必须立即落盘做检查点：否则 WAL 一清空，这批数据就只存在于内存，
        // 下次崩溃又要「没有快照 + 没有 WAL」而彻底丢失。
        // 这也是 WAL 的标准语义：recovery 之后必须 checkpoint。
        if (replayed > 0) {
            try {
                this._walCheckpointPending = true;
                this.save();
            } catch (e) {
                // 落盘失败：保留 WAL 以便下次启动重试
                this._walOps = ops;
                this._walFlushedCount = 0;
                this._walCheckpointPending = false;
                this._walReplaySummary = {
                    replayed, failed, at: Date.now(),
                    checkpointFailed: true, error: e.message
                };
                return;
            }
        }

        // save() 内部已调用 _checkpoint()，此处无需重复。
    }

    /**
     * 回放单条 WAL 记录
     * @returns {boolean} 是否成功应用
     */
    _replayWalOp(op) {
        switch (op.op) {
            case 'createTable':
                // #259：目录模式下的两种情形：
                //  a) 表文件已落盘 → 懒加载表对象即可（_walTargetTable）
                //  b) meta.json 已登记但 .jsql 未落盘（崩溃发生在首次刷盘前）
                //     → 需要按 WAL 里的 schema 重建表，否则行数据无处安放。
                //     _createTableSync 会因「meta 里已登记」抛 ER_TABLE_EXISTS_ERROR，
                //     这里先清掉那条陈旧的 meta 登记再重建。
                if (op.table && !this._tables[op.table]) {
                    const existing = this._walTargetTable(op.table);
                    if (!existing) {
                        if (this._dirMode && this._meta && this._meta.tables
                            && this._meta.tables[op.table]
                            && !fs.existsSync(this._tableFile(op.table))) {
                            delete this._meta.tables[op.table];
                        }
                        this._createTableSync(op.table, op.schema || {});
                    }
                }
                return true;

            case 'dropTable':
                // 目录模式下表是懒加载的：回放前先经 _walTargetTable 把 meta 登记的表
                // 加载出来，否则未加载的表会被整体跳过、meta 与 .jsql 文件残留复活（audit7 H1-2）。
                if (op.table) {
                    this._walTargetTable(op.table);
                    if (this._tables[op.table] || (this._dirMode && this._meta && this._meta.tables[op.table])) {
                        this._dropTableSync(op.table);
                    }
                }
                return true;

            case 'renameTable': {
                // 重命名也要能回放：否则崩溃恢复后表名会退回去，
                // 而后续的 insert/update 记录全都打在新名字上，全部丢失。
                const fromT = op.from && this._walTargetTable(op.from);
                const toExists = !!(this._tables[op.to] || (this._dirMode && this._meta && this._meta.tables[op.to]));
                if (op.from && op.to && fromT && !toExists) {
                    // 走同步核心：回放循环是同步的，不能 await async renameTable；
                    // 此前 fire-and-forget 导致后续按新表名写入在改名落地前执行，
                    // 新行丢失并残留旧表幽灵（audit7 H1-3）。
                    this._renameTableSync(op.from, op.to);
                }
                return true;
            }

            case 'insert':
            case 'update':
            case 'remove':
            case 'upsertRows':
            case 'removeRows':
            case 'replaceTable':
                // 数据类操作由 _recoverFromWAL 按序直接处理（需维护表内行序），
                // 不走这里。
                return false;

            // 事务标记：begin/commit/rollback/undo 本身不改数据状态，
            // 记录它们是为了可观测性；回放时跳过。
            case 'begin':
            case 'commit':
            case 'rollback':
            case 'rollbackTo':
            case 'savepoint':
            case 'undo':
            case 'restore':
            case 'import':
                return true;

            default:
                return false;
        }
    }

    // ============================================================
    // 表管理
    // ============================================================

    /**
     * S10-08：建表 schema 形状 / 列类型 / 列名校验。
     * 仅作用于公开 createTable 路径；内部 WAL 回放 / restore / 推断 schema 走 _createTableSync。
     */
    _validateTableSchema(name, schema) {
        if (schema === null || typeof schema !== 'object' || Array.isArray(schema)) {
            throw createError('ER_PARSE_ERROR', `Invalid schema for table '${name}': schema must be an object (schemaless tables use {})`);
        }
        // 空对象 {} 是引擎既有的 schemaless 建表口径（Mongo 集合/稀疏行），允许通过。
        const fields = Object.keys(schema);
        const seen = new Set();
        for (const field of fields) {
            if (SCHEMA_META_KEYS.has(field)) continue;
            if (seen.has(field)) throw createError('ER_DUP_FIELDNAME', field);
            seen.add(field);
            const def = schema[field];
            if (typeof def === 'string') continue; // 简写字符串由 parseFieldShorthand 解析
            if (def === null || typeof def !== 'object' || Array.isArray(def)) {
                throw createError('ER_PARSE_ERROR', `Invalid column '${field}' in table '${name}': definition must be an object`);
            }
            const type = def.type === undefined ? 'string' : String(def.type).toLowerCase();
            if (!KNOWN_COLUMN_TYPES.has(type)) {
                throw createError('ER_PARSE_ERROR', `Unknown column type '${def.type}' for column '${field}' in table '${name}'`);
            }
        }
    }

    _createTableSync(name, schema) {
        if (this._tables[name] || (this._dirMode && this._meta.tables[name])) {
            throw createError('ER_TABLE_EXISTS_ERROR', name);
        }
        const normalized = {};
        for (const [field, def] of Object.entries(schema || {})) {
            if (typeof def === 'string') normalized[field] = parseFieldShorthand(def.toLowerCase());
            else normalized[field] = def;
        }
        const table = new Table(name, normalized, this);
        this._tables[name] = table;
        this._tableNames.add(name);

        Object.defineProperty(this, name, {
            get: () => this._ensureTable(name) || this._tables[name],
            enumerable: true,
            configurable: true
        });

        if (this._versioning) {
            this._versions[name] = [];
        }
        if (this._dirMode) {
            this._meta.tables[name] = { file: encodeURIComponent(name) + '.jsql', schema: normalized };
            this._saveMeta();
        }

        this._markDirty(name);
        this._walWrite({ op: 'createTable', table: name, schema });
        this._emit('createTable', { name, schema });
        return table;
    }

    async createTable(name, schema) {
        this._assertWritableTx();
        if (!name || name.length > 64 || name === '.' || name === '..' || /[\x00-\x1f/\\]|\.\./.test(name)) {
            throw createError('ER_BAD_TABLE_NAME', name);
        }
        if (typeof schema === 'string') {
            const parsed = {};
            for (const seg of schema.split(',')) {
                const trimmed = seg.trim();
                if (!trimmed) continue;
                const parts = trimmed.split(/\s+/);
                const field = parts.shift();
                parsed[field] = parts.join(' ').toLowerCase().trim() || 'string';
            }
            schema = parsed;
        }
        this._validateTableSchema(name, schema);
        if (!(await this._runHooks('beforeCreateTable', [name, schema]))) throw createError('ER_PLUGIN_ABORT', 'createTable aborted by plugin');
        const table = this._createTableSync(name, schema);
        await this._runHooks('afterCreateTable', [name, schema]);
        return table;
    }

    _dropTableSync(name) {
        if (this._tables[name]) {
            delete this._tables[name];
        }
        delete this[name];
        delete this._versions[name];
        this._tableNames.delete(name);
        // audit11 B/07：删表时同步清掉归属该表的索引名登记，
        // 否则重建同名表后按名 DROP INDEX 会反查到上一张表的幽灵条目。
        if (this._indexRegistry) {
            const droppedLower = String(name).toLowerCase();
            for (const [regName, entry] of this._indexRegistry) {
                if (entry && String(entry.table).toLowerCase() === droppedLower) {
                    this._indexRegistry.delete(regName);
                }
            }
        }
        if (this._dirMode) {
            const meta = this._meta.tables[name];
            if (meta && meta.file) {
                try { fs.unlinkSync(path.join(this._filePath, meta.file)); }
                catch (e) { this._emit('error', { kind: 'dropTableFile', table: name, error: e }); }
            }
            delete this._meta.tables[name];
            this._dirtyTables.delete(name);
            this._saveMeta();
        }
        this._walWrite({ op: 'dropTable', table: name });
        this._markDirty(name);
        this._emit('dropTable', { name });
    }

    async dropTable(name) {
        this._assertWritableTx();
        if (!this._tables[name] && !(this._dirMode && this._meta.tables[name])) throw createError('ER_NO_SUCH_TABLE', name);
        // #200：被外键引用且存在引用行时禁止删除父表
        if (this._foreignReferencingRows(name).length > 0) {
            throw createError('ER_ROW_IS_REFERENCED_2', name);
        }
        if (!(await this._runHooks('beforeDropTable', [name]))) return;
        this._dropTableSync(name);
        await this._runHooks('afterDropTable', [name]);
    }

    /**
     * 表改名后重写所有子表的外键引用（Issue #246）。
     * 把 fk.table 从旧表名改成新表名，并同步 _indexRegistry 里的登记。
     */
    _rewriteViewTableRefs(oldName, newName) {
        const oldLower = String(oldName).toLowerCase();
        const walk = (node) => {
            if (!node || typeof node !== 'object') return false;
            let changed = false;
            if (Array.isArray(node)) {
                for (const item of node) if (walk(item)) changed = true;
                return changed;
            }
            for (const key of Object.keys(node)) {
                const val = node[key];
                if (key === 'table' && typeof val === 'string' && val.toLowerCase() === oldLower) {
                    node[key] = newName;
                    changed = true;
                } else if (walk(val)) {
                    changed = true;
                }
            }
            return changed;
        };
        if (!this._views) return;
        for (const view of Object.values(this._views)) {
            if (view && view.select) walk(view.select);
        }
    }

    /**
     * 列改名后重写依赖视图 AST 里的列引用（与表改名的 _rewriteViewTableRefs 对应）。
     * 只改写未限定、或限定到本表的列名；显式列名清单 view.columns 同步更新。
     */
    _rewriteViewColumnRefs(tableName, oldCol, newCol) {
        if (!this._views) return;
        const oldLower = String(oldCol).toLowerCase();
        const tLower = String(tableName).toLowerCase();
        const walk = (node) => {
            if (!node || typeof node !== 'object') return;
            if (Array.isArray(node)) { for (const x of node) walk(x); return; }
            for (const key of Object.keys(node)) {
                const val = node[key];
                if (key === 'type' && val === 'column' && typeof node.name === 'string') {
                    const parts = node.name.split('.');
                    const bare = parts[parts.length - 1];
                    if (bare.toLowerCase() !== oldLower) continue;
                    if (parts.length > 1 && parts[0].toLowerCase() !== tLower) continue;
                    parts[parts.length - 1] = newCol;
                    node.name = parts.join('.');
                } else walk(val);
            }
        };
        for (const view of Object.values(this._views)) {
            if (!view) continue;
            if (Array.isArray(view.columns)) {
                view.columns = view.columns.map(c =>
                    String(c).toLowerCase() === oldLower ? newCol : c);
            }
            if (view.select) walk(view.select);
        }
    }

    _rewriteForeignKeyRefs(oldName, newName) {
        const oldKey = String(oldName).toLowerCase();
        for (const table of Object.values(this._tables)) {
            if (!table || !Array.isArray(table._foreignKeys)) continue;
            for (const fk of table._foreignKeys) {
                if (String(fk.table).toLowerCase() === oldKey) {
                    fk.table = newName;
                }
            }
        }
    }

    /**
     * audit11 B/08：父表被引用列改名后，级联更新所有子表外键的 refField。
     * 只改 fk.table（表名）不够 —— 外键校验按 refField（父表列名）反查，
     * 列名陈旧会让合法子行被外键校验假阳性拦截。
     */
    _rewriteForeignKeyRefField(parentTable, oldCol, newCol) {
        const parent = String(parentTable).toLowerCase();
        for (const table of Object.values(this._tables)) {
            if (!table || !Array.isArray(table._foreignKeys)) continue;
            for (const fk of table._foreignKeys) {
                if (String(fk.table).toLowerCase() === parent && fk.refField === oldCol) {
                    fk.refField = newCol;
                    // 同步子表 schema 里的外键定义，保证快照落盘 / 重开后不回退到旧列名。
                    const def = table._schema && table._schema[fk.field];
                    if (def && def.foreignKey) def.foreignKey.field = newCol;
                    if (Array.isArray(def && def.foreignKeys)) {
                      for (const k of def.foreignKeys) if (k.field === oldCol) k.field = newCol;
                    }
                }
            }
        }
    }

    /**
     * 找出所有引用指定父表的子表外键，且子表中至少有一行非空引用值。
     * 用于 DROP TABLE / TRUNCATE 的引用完整性检查。
     */
    _foreignReferencingRows(parentName) {
        const target = String(parentName).toLowerCase();
        const refs = [];
        for (const [childName, table] of Object.entries(this._tables)) {
            for (const fk of (table._foreignKeys || [])) {
                if (String(fk.table).toLowerCase() !== target) continue;
                const hasRow = table._rows.some(r => r[fk.field] !== undefined && r[fk.field] !== null);
                if (hasRow) refs.push({ child: childName, field: fk.field });
            }
        }
        return refs;
    }

    /**
     * 重命名表。
     *
     * 单独写成引擎方法而不是在 SQL 层拼：表名不只存在 _tables 里 ——
     * _tableNames、db.<表名> 这个取值属性、_versions、_meta.tables（目录模式）
     * 各自都存了一份。漏掉任何一个都会留下一张「半改名」的表：
     * 查得到数据却列不出来，或者反过来。
     */
    async renameTable(oldName, newName, { ifExists = false } = {}) {
        this._assertWritableTx();
        if (oldName === newName) {
            if (!this._tables[oldName]) {
                if (ifExists) return false;
                throw createError('ER_NO_SUCH_TABLE', oldName);
            }
            return true;   // 改成同名 = 无事发生，不算错
        }
        if (!this._tables[oldName]) {
            if (ifExists) return false;
            throw createError('ER_NO_SUCH_TABLE', oldName);
        }
        if (this._tables[newName] || (this._dirMode && this._meta.tables[newName])) {
            throw createError('ER_TABLE_EXISTS_ERROR', newName);
        }
        if (!newName || newName.length > 64 || newName === '.' || newName === '..' ||
            /[\x00-\x1f/\\]|\.\./.test(newName)) {
            throw createError('ER_BAD_TABLE_NAME', newName);
        }
        if (!(await this._runHooks('beforeRenameTable', [oldName, newName]))) return false;

        this._renameTableSync(oldName, newName);
        await this._runHooks('afterRenameTable', [oldName, newName]);
        return true;
    }

    /**
     * 改名的同步状态变更核心（不含插件钩子）。
     * 回放路径是同步循环、无法 await async renameTable；此前回放 fire-and-forget
     * 一个 Promise，紧随其后按新表名写入的帧在改名落地前就执行，导致新行丢失、
     * 旧表名残留幽灵登记（audit7 H1-3）。回放与公共 API 共用这一同步实现。
     */
    _renameTableSync(oldName, newName) {
        const table = this._tables[oldName];
        if (!table) return false;

        // 目录模式：先把物理文件挪过去。放在改动内存状态之前 ——
        // 文件挪失败就整体放弃，不会留下内存与磁盘不一致的状态。
        if (this._dirMode && this._meta.tables[oldName]) {
            const meta = this._meta.tables[oldName];
            const oldFile = meta.file;
            const newFile = encodeURIComponent(newName) + '.jsql';
            if (oldFile && oldFile !== newFile) {
                const from = path.join(this._filePath, oldFile);
                const to = path.join(this._filePath, newFile);
                if (fs.existsSync(from)) {
                    try { fs.renameSync(from, to); }
                    catch (e) { throw createError('ER_FILE_NOT_FOUND', `${oldFile} → ${newFile}: ${e.message}`); }
                }
                meta.file = newFile;
            }
        }

        delete this._tables[oldName];
        table._name = newName;
        this._tables[newName] = table;

        // #246：改名后必须同步重写所有子表的外键引用。
        // 此前只改 _tables 的键，子表 _foreignKeys 里的 fk.table 仍是旧名 →
        // 悬空引用让外键校验与 ON DELETE CASCADE 全部静默失效：
        // 坏引用能写进表，删父行也不级联。
        // MySQL 8.0 的 RENAME TABLE 同样会更新数据字典里的外键引用。
        this._rewriteForeignKeyRefs(oldName, newName);

        // #385：视图 AST 里快照了建视图时的基表名，RENAME TABLE 不重写 → 视图悬空。
        this._rewriteViewTableRefs(oldName, newName);

        // #358：CREATE INDEX 时按索引名登记了 索引名 → { table, columns }。
        // RENAME TABLE 只改 _tables 键，登记表还指旧名 → 之后无条件 DROP INDEX
        // 按名反查不到表，索引删不掉且登记项残留。
        if (this._indexRegistry && typeof this._indexRegistry.forEach === 'function') {
            for (const entry of this._indexRegistry.values()) {
                if (entry && String(entry.table).toLowerCase() === String(oldName).toLowerCase()) entry.table = newName;
            }
        }

        this._tableNames.delete(oldName);
        this._tableNames.add(newName);

        delete this[oldName];
        Object.defineProperty(this, newName, {
            get: () => this._ensureTable(newName) || this._tables[newName],
            enumerable: true,
            configurable: true
        });

        if (this._versioning && this._versions[oldName]) {
            this._versions[newName] = this._versions[oldName];
            delete this._versions[oldName];
        }
        if (this._dirMode && this._meta.tables[oldName]) {
            const meta = this._meta.tables[oldName];
            delete this._meta.tables[oldName];
            this._meta.tables[newName] = meta;
            this._dirtyTables.delete(oldName);
            this._dirtyTables.add(newName);
            this._saveMeta();
        }

        this._dirtyTables.delete(oldName);
        this._markDirty(newName);
        this._walWrite({ op: 'renameTable', from: oldName, to: newName });
        this._emit('renameTable', { from: oldName, to: newName });
        return true;
    }

    hasTable(name) {
        // #262：损坏的表不再报告为「存在」—— 否则 meta 说在、查询说缺表，
        // 两种状态互相矛盾且没有任何告警。
        if (this._corruptTables && this._corruptTables[name]) return false;
        if (this._tables[name]) return true;
        if (!this._dirMode || !this._meta.tables[name]) return false;
        // 主动探测：首次访问前损坏状态还没记录，这里触发一次加载判定
        this._ensureTable(name);
        return !(this._corruptTables && this._corruptTables[name]);
    }

    getTables() {
        const names = new Set(Object.keys(this._tables));
        if (this._dirMode) {
            for (const name of Object.keys(this._meta.tables)) {
                // #262：跳过已确认损坏的表，避免列出「查不到」的幽灵表
                if (this._corruptTables && this._corruptTables[name]) continue;
                // 主动探测损坏状态，保证 getTables 与实际可查询状态一致
                this._ensureTable(name);
                if (this._corruptTables && this._corruptTables[name]) continue;
                names.add(name);
            }
        }
        // __meta__ 是框架内部迁移版本记账表，不进入用户侧表内省
        // （getTables / SHOW TABLES / information_schema.tables 共用本清单口径）。
        names.delete('__meta__');
        return [...names];
    }

    /**
     * 列出损坏的表及其原因（#262）。
     * @returns {Object<string, Error>} tableName -> 加载错误
     */
    getCorruptTables() {
        return { ...(this._corruptTables || {}) };
    }

    /** #453：meta.json 损坏后兜底恢复的排障记录（未损坏时为 null）。 */
    getMetaCorruption() {
        return this._metaCorrupt ? { ...this._metaCorrupt } : null;
    }

    /**
     * audit10 G9：打开侧恢复可见性报告。
     * 标明快照/WAL 配套是否齐全、是否仅 WAL 部分重建、截断尾帧与丢弃帧数、
     * 恢复行数；无异常时为 null。供排障与备份完整性核对。
     */
    getRecoveryReport() {
        return this._recoveryReport ? { ...this._recoveryReport } : null;
    }

    /**
     * S10-04：WAL 恢复质量对外观测入口。
     * 回放条数 / 截断告警 / 最近一次写盘错误此前只挂在内部字段上，注释指向的
     * getWALInfo() 未落地，外部无法观测 WAL 恢复异常。这里统一透出。
     */
    getWALInfo() {
        return {
            enabled: !!this._walEnabled,
            // S10-14：WAL 关闭时不透出伪文件路径。
            path: this._walEnabled ? this._walPath : null,
            pendingOps: Math.max(0, this._walOps.length - this._walFlushedCount),
            flushedCount: this._walFlushedCount,
            replaySummary: this._walReplaySummary ? { ...this._walReplaySummary } : null,
            lastError: this._walError
                ? {
                    message: this._walError.message,
                    code: this._walError.code || this._walError.errno || null
                }
                : null
        };
    }

    /** audit10 G9：本库文件的格式版本/生产方标识（旧文件 legacy: true）。 */
    getFormatInfo() {
        return this._fileFormat ? { ...this._fileFormat } : null;
    }

    getTableSchema(name) {
        const table = this._ensureTable(name);
        if (table) return table._schema;
        if (this._dirMode && this._meta.tables[name]) return this._meta.tables[name].schema;
        // 与 find/count/insert 等 CRUD 口径一致：缺失表抛 ER_NO_SUCH_TABLE(1146)，
        // 不再静默返回 null。
        throw this._noSuchTable(name);
    }

    // ============================================================
    // 视图
    // ============================================================

    /**
     * 创建视图（虚拟表）
     * @param {string} name - 视图名
     * @param {function} queryFn - (db) => Query 实例
     * @example
     * db.createView('adults', db => db.users.where({ age: { $gte: 18 } }).select(['name', 'age']));
     */
    createView(name, queryFn) {
        if (this._views[name]) throw createError('ER_TABLE_EXISTS_ERROR', name);
        // S10-13：queryFn 必须为函数，且视图名不得遮蔽内置方法/属性。
        if (typeof queryFn !== 'function') {
            throw createError('ER_PARSE_ERROR', `View '${name}': queryFn must be a function`);
        }
        if (this._isReservedApiName(name)) throw createError('ER_BAD_TABLE_NAME', name);
        this._views[name] = { queryFn };

        Object.defineProperty(this, name, {
            get: () => {
                const q = queryFn(this);
                return {
                    get: () => q.get(),
                    first: () => q.first(),
                    count: () => q.count(),
                    sum: (f) => q.sum(f),
                    avg: (f) => q.avg(f),
                    min: (f) => q.min(f),
                    max: (f) => q.max(f),
                    _query: q
                };
            },
            enumerable: true,
            configurable: true
        });
    }

    dropView(name) {
        if (!this._views[name]) throw createError('ER_NO_SUCH_TABLE', name);
        delete this._views[name];
        delete this[name];
    }

    getViews() {
        return Object.keys(this._views);
    }

    /** 可跨进程持久化的 SQL 视图定义（createView() 的闭包无法序列化，跳过）。 */
    _serializeSQLViews() {
        const out = [];
        for (const [key, view] of Object.entries(this._views || {})) {
            if (!view || typeof view !== 'object' || !view.select) continue;
            out.push({ name: view.name || key, columns: view.columns || null, select: view.select, source: view.source || null });
        }
        return out;
    }

    _restoreSQLViews(views) {
        if (!Array.isArray(views)) return;
        if (!this._views) this._views = Object.create(null);
        for (const v of views) {
            if (!v || !v.name || !v.select) continue;
            this._views[String(v.name).toLowerCase()] = {
                name: v.name,
                columns: v.columns || null,
                select: v.select,
                source: v.source || null,
                ...(v.checkOption ? { checkOption: v.checkOption } : {})
            };
        }
    }

    /** 序列化显式命名索引登记表（SHOW INDEX / DROP INDEX 依赖它，必须随库持久化）。 */
    _serializeIndexRegistry() {
        const out = {};
        for (const [key, entry] of this._indexRegistry || []) {
            if (!entry || !entry.name || !entry.table || !Array.isArray(entry.columns)) continue;
            out[key] = {
                name: entry.name,
                table: entry.table,
                columns: entry.columns.slice(),
                unique: !!entry.unique,
                ...(entry.addedColumnUnique ? { addedColumnUnique: true } : {})
            };
        }
        return out;
    }

    _restoreIndexRegistry(raw) {
        const map = new Map();
        const entries = Array.isArray(raw) ? raw : (raw && typeof raw === 'object' ? Object.values(raw) : []);
        for (const entry of entries) {
            if (!entry || !entry.name || !entry.table || !Array.isArray(entry.columns)) continue;
            const key = String(entry.name).toLowerCase();
            map.set(key, {
                name: entry.name,
                table: entry.table,
                columns: entry.columns.slice(),
                unique: !!entry.unique,
                ...(entry.addedColumnUnique ? { addedColumnUnique: true } : {})
            });
        }
        this._indexRegistry = map;
    }

    // ============================================================
    // 触发器
    // ============================================================

    /**
     * 创建触发器
     * @param {string} name - 触发器名
     * @param {object} options - { event: 'insert'|'update'|'remove', table: 'tableName', timing: 'before'|'after' }
     * @param {function} callback - 触发时执行的回调
     */
    createTrigger(name, options, callback) {
        if (this._triggers[name]) throw createError('ER_TRIGGER_EXISTS', name);
        // S10-09：options 必须为对象；此前缺 options 时读 options.table 抛裸 TypeError。
        if (options === null || typeof options !== 'object' || Array.isArray(options)) {
            throw createError('ER_PARSE_ERROR', `Trigger '${name}': options must be an object with event and table`);
        }
        const table = this._ensureTable(options.table);
        if (!table) throw createError('ER_NO_SUCH_TABLE', options.table);

        // S10-09：timing 限定 before/after；callback 必须为函数，否则登记死触发器。
        const timing = options.timing || 'before';
        if (timing !== 'before' && timing !== 'after') {
            throw createError('ER_PARSE_ERROR', `Unknown trigger timing '${timing}' (expected before/after)`);
        }
        if (typeof callback !== 'function') {
            throw createError('ER_PARSE_ERROR', `Trigger '${name}': callback must be a function`);
        }
        // SQL 习惯把删除触发器写作 DELETE；内部钩子名是 beforeRemove/afterRemove。
        // 别名归一到 remove，否则 event:'delete' 拼出 beforeDelete 挂不进注册表，
        // 回调被静默丢弃却仍在 getTriggers() 里显示为已登记的死触发器。
        const EVENT_ALIAS = { insert: 'insert', update: 'update', remove: 'remove', delete: 'remove' };
        const event = EVENT_ALIAS[options.event];
        if (!event) throw createError('ER_PARSE_ERROR', `Unknown trigger event '${options.event}' (expected insert/update/remove/delete)`);
        const hookName = timing + event.charAt(0).toUpperCase() + event.slice(1);
        this._triggers[name] = { timing, event: options.event, table: options.table, callback, hookName };
        // 闭包不可跨进程序列化：在进程内缓存签名→回调，供同进程 restore 复用。
        _liveTriggerCallbacks.set(_triggerKey(name, options.event, options.table), callback);
        table.on(hookName, callback);
    }

    dropTrigger(name) {
        const trigger = this._triggers[name];
        if (!trigger) throw createError('ER_TRIGGER_NOT_FOUND', name);
        const table = this._ensureTable(trigger.table);
        if (table) table.off(trigger.hookName, trigger.callback);
        delete this._triggers[name];
        _liveTriggerCallbacks.delete(_triggerKey(name, trigger.event, trigger.table));
    }

    getTriggers() {
        return Object.keys(this._triggers).map(name => ({
            name,
            timing: this._triggers[name].timing || null,
            event: this._triggers[name].event,
            table: this._triggers[name].table
        }));
    }

    // ============================================================
    // CSV 导入/导出
    // ============================================================

    /**
     * 从 CSV 文件导入数据到表
     * @param {string} filePath - CSV 文件路径
     * @param {string} tableName - 目标表名
     * @param {object} options - { delimiter: ',', hasHeader: true, skipRows: 0, mapping: { csvCol: schemaCol } }
     */
    importCSV(filePath, tableName, options = {}) {
        this._assertWritableTx();
        const table = this._ensureTable(tableName);
        if (!table) throw this._noSuchTable(tableName);

        const delimiter = options.delimiter || ',';
        const hasHeader = options.hasHeader !== false;
        const skipRows = options.skipRows || 0;
        const mapping = options.mapping || null;
        // #455：strict 模式下不可解析的类型值直接抛错；默认降级为 warnings 并跳过该行，
        // 不再把非数值整数静默置 0、非真值布尔静默置 false。
        const strict = options.strict === true;

        const content = fs.readFileSync(filePath, 'utf8');
        // #184：RFC 4180 允许引号字段内出现换行，不能先按行切分
        const records = this._parseCSV(content, delimiter);

        let headers = [];
        let startRow = 0;

        if (hasHeader) {
            headers = records[0] || [];
            startRow = 1 + skipRows;
        } else {
            startRow = skipRows;
        }

        const warnings = [];
        let count = 0;
        // 表头大小写折叠映射（与 migrate.importFromCSV 口径一致）：表头 ID 也能命中 schema 列 id。
        const schemaByLower = new Map();
        for (const k of Object.keys(table._schema || {})) schemaByLower.set(String(k).toLowerCase(), k);
        for (let i = startRow; i < records.length; i++) {
            const values = records[i];
            if (values.length === 0) continue;

            const data = {};
            const castCtx = { warnings, row: i };
            if (mapping) {
                for (const [csvCol, schemaCol] of Object.entries(mapping)) {
                    const idx = hasHeader ? headers.indexOf(csvCol) : parseInt(csvCol);
                    if (idx >= 0 && idx < values.length) {
                        data[schemaCol] = this._castValue(values[idx], table._schema[schemaCol], { ...castCtx, field: schemaCol });
                    }
                }
            } else if (hasHeader) {
                for (let j = 0; j < headers.length; j++) {
                    const schemaCol = schemaByLower.get(String(headers[j]).toLowerCase());
                    if (j < values.length && schemaCol) {
                        data[schemaCol] = this._castValue(values[j], table._schema[schemaCol], { ...castCtx, field: schemaCol });
                    }
                }
            }

            if (Object.keys(data).length > 0) {
                try {
                    table.insert(data);
                    count++;
                } catch (e) {
                    if (strict) throw e;
                    warnings.push({
                        row: i,
                        code: e.code || e.errno || 'ER_TRUNCATED_WRONG_VALUE',
                        message: e.message,
                    });
                }
            }
        }

        // 与 migrate 路径一致：返回 { count, warnings }，告警随结果带回上层
        return { count, warnings };
    }

    /**
     * 导出表数据到 CSV 文件
     */
    exportCSV(filePath, tableName, query = {}, options = {}) {
        const table = this._ensureTable(tableName);
        if (!table) throw this._noSuchTable(tableName);

        const delimiter = options.delimiter || ',';
        const rows = table._applyFilter(table._rows, query);
        const fields = options.fields || Object.keys(table._schema).filter(f => f !== '_softDelete');

        const lines = [];
        lines.push(fields.map(f => this._csvEscape(f, delimiter)).join(delimiter));

        for (const row of rows) {
            lines.push(fields.map(f => {
                const val = row[f];
                // S10-10：NULL 与空串必须可区分（MySQL 约定 NULL 写 \N）；字面量 \N 转义为 \\N。
                if (val === null || val === undefined) return '\\N';
                const s = String(val);
                if (s === '\\N') return '\\\\N';
                return this._csvEscape(s, delimiter);
            }).join(delimiter));
        }

        const dir = path.dirname(filePath);
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(filePath, lines.join('\n'), 'utf8');
        return lines.length - 1;
    }

    /**
     * RFC 4180 解析：引号内的 CR/LF、逗号和双引号都是数据；
     * 非引号字段保留首尾空格（原实现会 trim，破坏有意义的数据）。
     */
    _parseCSV(text, delimiter) {
        const records = [];
        let record = [];
        let field = '';
        let fieldStarted = false;
        let inQuotes = false;
        const s = String(text).replace(/^\uFEFF/, '');

        const pushField = () => {
            record.push(field);
            field = '';
            fieldStarted = false;
        };
        const pushRecord = () => {
            pushField();
            records.push(record);
            record = [];
        };

        for (let i = 0; i < s.length; i++) {
            const ch = s[i];
            if (inQuotes) {
                if (ch === '"') {
                    if (s[i + 1] === '"') { field += '"'; i++; }
                    else inQuotes = false;
                } else {
                    field += ch;
                }
            } else if (ch === '"') {
                // RFC 4180：双引号只有在字段起始位置才是引号元字符；字段已写入
                // 字符后再出现的 `"` 按普通字符保留（与 migrate.parseCSV 口径一致）。
                if (field === '') {
                    inQuotes = true;
                    fieldStarted = true;
                } else {
                    field += ch;
                }
            } else if (ch === delimiter) {
                pushField();
            } else if (ch === '\r' || ch === '\n') {
                if (ch === '\r' && s[i + 1] === '\n') i++;
                // 空行不是记录；被引号包裹的空字段仍然算数据
                if (record.length > 0 || field !== '' || fieldStarted) pushRecord();
                else { field = ''; fieldStarted = false; }
            } else {
                field += ch;
                fieldStarted = true;
            }
        }
        if (record.length > 0 || field !== '' || fieldStarted) pushRecord();
        return records;
    }

    _parseCSVLine(line, delimiter) {
        const records = this._parseCSV(line, delimiter);
        return records.length > 0 ? records[0] : [];
    }

    _csvEscape(value, delimiter) {
        // 含分隔符、引号、换行或裸回车的字段都必须加引号；否则 \r 在重新解析时
        // 会被当成记录边界，一行被拆成两条记录（与解析端 _parseCSV 的 CR 口径对称）。
        if (value.includes(delimiter) || value.includes('"') || value.includes('\n') || value.includes('\r')) {
            return '"' + value.replace(/"/g, '""') + '"';
        }
        return value;
    }

    _castValue(value, schemaDef, ctx) {
        if (!schemaDef) return value;
        // S10-10：MySQL \N 为显式 NULL 标记，\\N 为字面量 \N（与 migrate 层 #235 同口径）。
        if (value === '\\N') return null;
        if (value === '\\\\N') return '\\N';
        if (value === null || value === undefined) return value;
        const type = String(schemaDef.type || '').toLowerCase();
        // 空串：字符串列保留 ''；其余类型归一为 null，不再作为非法数值把整行丢弃。
        if (value === '') return (['string', 'text', 'varchar', 'char'].includes(type)) ? '' : null;
        const raw = String(value).trim();
        switch (type) {
            case 'integer':
            case 'int':
            case 'bigint': {
                // #455：不再 `parseInt(...) || 0` 把解析失败吞成 0；非法整数值记入告警并保留原值，
                // 由表校验层拒绝（strict 模式下 importCSV 直接抛错）。
                if (/^[+-]?\d+$/.test(raw)) return parseInt(raw, 10);
                this._recordCastWarning(ctx, type, value);
                return value;
            }
            case 'number':
            case 'float':
            case 'double':
            case 'real':
            case 'decimal': {
                if (raw !== '' && !Number.isNaN(Number(raw))) return Number(raw);
                this._recordCastWarning(ctx, type, value);
                return value;
            }
            case 'boolean': {
                // #455：只识别规范真值/假值；其余不可识别的值不再一律归 false，记入告警并保留原值。
                const low = raw.toLowerCase();
                if (low === 'true' || low === '1') return true;
                if (low === 'false' || low === '0') return false;
                this._recordCastWarning(ctx, type, value);
                return value;
            }
            case 'array': try { return JSON.parse(value); } catch(e) { return [value]; }
            case 'object': try { return JSON.parse(value); } catch(e) { return {}; }
            case 'date':
            case 'datetime':
            case 'timestamp':
            case 'time':
                return value;
            default: return value;
        }
    }

    _recordCastWarning(ctx, type, value) {
        if (!ctx || !Array.isArray(ctx.warnings)) return;
        ctx.warnings.push({
            row: ctx.row,
            field: ctx.field,
            type,
            value: String(value),
            message: `Truncated incorrect ${type} value: '${value}'`,
        });
    }

    // ============================================================
    // 数据库统计
    // ============================================================

    /**
     * 获取数据库统计信息
     */
    stats() {
        // S10-01：目录/混合模式表是懒加载的；与 backup() 同一口径，先按 meta 注册表
        // 把未触达的表载入内存，否则 stats() 会把整库误报成 0 tables / 0 rows。
        this._ensureAllTablesLoaded();
        const tableStats = {};
        let totalRows = 0;
        let totalIndexes = 0;
        let totalBTrees = 0;

        for (const [name, table] of Object.entries(this._tables)) {
            if (name === '__meta__') continue;
            // S10-01：与 count()/find() 可见行口径一致，软删除行不计入 stats 行数。
            const rowCount = table._getVisibleRows().length;
            const indexCount = Object.keys(table._indexes).length;
            const btreeCount = Object.keys(table._btrees).length;
            const sizeEstimate = bigintJson.stringify(table._rows).length;
            tableStats[name] = {
                rowCount,
                indexCount: indexCount + btreeCount,
                btreeCount,
                sizeEstimate,
                primaryKey: table._primaryKey,
                columns: Object.keys(table._schema).length,
                softDelete: table._softDelete,
                foreignKeys: table._foreignKeys.length,
                hooks: Object.values(table._hooks).reduce((s, a) => s + a.length, 0)
            };
            totalRows += rowCount;
            totalIndexes += indexCount;
            totalBTrees += btreeCount;
        }

        return {
            tables: Object.keys(this._tables).filter(t => t !== '__meta__').length,
            views: Object.keys(this._views).length,
            triggers: Object.keys(this._triggers).length,
            migrations: this._migrations.length,
            plugins: this._plugins.length,
            totalRows,
            totalIndexes,
            totalBTrees,
            memoryMode: this._memoryMode,
            versioning: this._versioning,
            encrypted: !!this._encryptKey,
            walEnabled: this._walEnabled,
            fileLockEnabled: this._fileLockEnabled,
            isolationLevel: this._isolationLevel,
            slowQueryThreshold: this._slowQueryThreshold,
            slowQueriesCount: this._slowQueries.length,
            tableStats
        };
    }

    // ============================================================
    // 慢查询日志
    // ============================================================

    /**
     * 记录慢查询
     */
    _logSlowQuery(sql, durationMs, rowsReturned) {
        if (this._slowQueryThreshold < 0) return;
        if (this._slowQueryThreshold > 0 && durationMs < this._slowQueryThreshold) return;

        this._slowQueries.push({
            sql,
            duration: durationMs,
            rows: rowsReturned,
            timestamp: Date.now()
        });

        // 限制日志数量
        if (this._slowQueries.length > 1000) {
            this._slowQueries = this._slowQueries.slice(-500);
        }
    }

    /**
     * 获取慢查询日志
     * @param {number} limit - 返回最近 N 条
     */
    getSlowQueries(limit = 50) {
        // S10-14：limit 必须为非负整数；负数/NaN 回退默认 50，避免 slice(-limit) 静默扭曲条数。
        let n = limit;
        if (!Number.isInteger(n) || n < 0) n = 50;
        return this._slowQueries.slice(-n).reverse();
    }

    /**
     * 清空慢查询日志
     */
    clearSlowQueries() {
        this._slowQueries = [];
    }

    /**
     * 设置慢查询阈值
     * @param {number} ms - 毫秒，0 禁用
     */
    setSlowQueryThreshold(ms) {
        this._slowQueryThreshold = ms;
    }

    // ============================================================
    // 多数据库
    // ============================================================

    /**
     * S10-03/13：名称不得遮蔽 Database 原型方法/属性（如 close/save/backup/on），
     * 也不得覆盖既有表访问器；否则实例关闭/写入流程会被附属库或视图 getter 替换。
     */
    _isReservedApiName(name) {
        if (typeof name !== 'string' || !name) return true;
        if (Object.getOwnPropertyNames(Database.prototype).includes(name)) return true;
        if (this._tables && this._tables[name]) return true;
        return false;
    }

    /**
     * 附加另一个数据库（跨库查询）
     */
    attach(name, db) {
        if (this._attached[name]) throw createError('ER_DBATTACH_EXISTS', name);
        if (this._isReservedApiName(name)) throw createError('ER_BAD_TABLE_NAME', name);
        this._attached[name] = db;

        Object.defineProperty(this, name, {
            get: () => db,
            enumerable: true,
            configurable: true
        });
    }

    detach(name) {
        if (!this._attached[name]) throw createError('ER_DBATTACH_NOT_FOUND', name);
        delete this._attached[name];
        delete this[name];
    }

    getAttached() {
        return Object.keys(this._attached);
    }

    // ============================================================
    // 事务（支持隔离级别）
    // ============================================================

    // ============================================================
    // 事务（支持隔离级别）与保存点
    // ============================================================

    /**
     * 抓一份「所有表」的快照。
     *
     * 形状与 beginTx 的 _txSnapshot 一致（表名 → {rows, schema}），
     * 让「事务开始」「保存点」「两种回滚」共用同一套还原逻辑。
     *
     * 必须是深拷贝：行里可能含嵌套对象/数组，浅拷贝的话回滚之后
     * 调用方手里的引用仍指向已被改动的数据。
     */
    _captureTxSnapshot() {
        const snap = {};
        for (const [name, table] of Object.entries(this._tables)) {
            snap[name] = {
                rows: bigintJson.parse(bigintJson.stringify(table.toJSON())),
                // #199：schema 必须深拷贝（到列定义层），否则 ALTER TABLE 会直接改到快照，
                // ROLLBACK 后列结构无法还原。逐列浅拷贝可保留 check/computed 函数引用。
                schema: Object.fromEntries(Object.entries(table._schema).map(
                    ([k, v]) => [k, v && typeof v === 'object' ? { ...v } : v]
                )),
                // 自增计数器也要存：否则回滚掉刚插入的行之后，
                // 下一次插入会跳过已用过的号（用户看到 id 从 2 开始会困惑）。
                // 原有 rollback() 一直是这么做的，保存点保持一致。
                autoIncrement: table._autoIncrement,
                hooks: table._hooks
            };
        }
        // audit16 D-03：索引名登记表一并快照，回滚后撤销事务内登记的陈旧索引名条目。
        snap.__indexRegistry = Array.from(this._indexRegistry || []).map(
            ([k, v]) => [k, v && typeof v === 'object' ? { ...v } : v]
        );
        // audit21 S1-02：视图登记一并深拷快照，回滚需撤销事务内新建视图、恢复被删视图。
        snap.__views = bigintJson.parse(bigintJson.stringify(this._views || {}));
        return snap;
    }

    /**
     * 把数据还原到某个快照。
     *
     * 还原时**再深拷贝一次**是关键：同一个保存点可以被 ROLLBACK TO 多次，
     * 若把快照里的数组直接交给表，后续写入会改坏快照本身，
     * 第二次回滚拿到的就不是最初的状态了。
     *
     * 快照里没有的表要删掉 —— 否则「保存点之后才建的表」会残留，
     * 回滚完却多出一张当时并不存在的表。
     */
    _restoreTxSnapshot(snap) {
        if (!snap) return;
        for (const name of Object.keys(this._tables)) {
            if (snap[name]) continue;
            // #452：事务内 CREATE TABLE 回滚必须彻底撤销。目录模式下只删内存
            // 表对象会留下 meta 登记与 .jsql 文件，重开后被回滚的表连同未提交
            // 行一起复活。这里与 _dropTableSync 对齐：清 meta 登记、删表文件、
            // 摘掉访问器与表名登记。
            if (this._dirMode) {
                const meta = this._meta.tables[name];
                if (meta && meta.file) {
                    try { fs.unlinkSync(path.join(this._filePath, meta.file)); } catch (e) { /* 文件已不存在 */ }
                }
                delete this._meta.tables[name];
                this._dirtyTables.delete(name);
            }
            delete this[name];
            delete this._versions[name];
            this._tableNames.delete(name);
            delete this._tables[name];
        }
        if (this._dirMode) this._saveMeta();
        // audit16 D-03：还原索引名登记表到快照状态（撤销事务内新增 / 删除的条目）。
        this._indexRegistry = new Map((snap.__indexRegistry || []).map(
            ([k, v]) => [k, v && typeof v === 'object' ? { ...v } : v]
        ));
        // audit21 S1-02：还原视图登记到快照状态（撤销事务内新建视图、恢复被删视图）。
        const snapViews = snap.__views || {};
        this._views = this._views || Object.create(null);
        for (const k of Object.keys(this._views)) {
            if (!(k in snapViews)) delete this._views[k];
        }
        this._views = bigintJson.parse(bigintJson.stringify(snapViews));
        for (const [name, entry] of Object.entries(snap)) {
            if (name === '__indexRegistry' || name === '__views') continue;
            const rows = bigintJson.parse(bigintJson.stringify(entry.rows));
            const prev = this._tables[name];
            // #199：用快照 schema 重建表对象，确保 ADD/DROP/MODIFY COLUMN、
            // 默认值、约束与派生缓存一并回滚。保留 hooks，避免回滚丢监听器。
            const schema = Object.fromEntries(Object.entries(entry.schema || {}).map(
                ([k, v]) => [k, v && typeof v === 'object' ? { ...v } : v]
            ));
            const table = new Table(name, schema, this);
            if (prev && prev._hooks) table._hooks = prev._hooks;
            table._loadRows(rows);
            this._tables[name] = table;
            // 回滚恢复是整表状态替换：行级脏集合必须按全量重写口径标记，
            // 否则下次 delta 刷盘只追加后续改动行，被回滚保留的旧行永远不落盘。
            if (typeof table._markAllRowsDirty === 'function') table._markAllRowsDirty();
            // B1-2: 恢复后必须重新标记脏，否则 rollback 后 _flushDirty 空转
            // —— 事务写已落盘（900/600），回滚恢复正确数据（1000/500）到内存，
            // 但若不标记脏，_flushDirty 检测 _dirtyTables.size===0 直接 return，
            // 正确数据永远写不进磁盘，重启后回滚被逆转（900 复活）。
            // audit9 A9-D#3：重建的新表脏集为空，增量刷盘会在 _peekDirtyRows 处
            // 读到空集而空转；标记整表脏，让目录模式下次刷盘走整表重写，覆盖已落盘的
            // 保存点之后写入（否则重开后那些行复活）。
            if (typeof table._markAllRowsDirty === 'function') table._markAllRowsDirty();
            if (this._dirMode) this._dirtyTables.add(name);
            // _loadRows 只会把计数器往上抬（取现有行的最大值），
            // 所以「回滚掉刚插入的行」之后还得显式退回去。
            if (entry.autoIncrement !== undefined) {
                table._autoIncrement = entry.autoIncrement;
            }
        }
        this._dirty = true;
    }

    /**
     * 是否有进行中的事务。
     *
     * audit16 D-01：SQL `BEGIN`（beginTx 路径）与 JS API `begin()` 共用同一个
     * `this._transaction` 事务对象；`_txId` / `_txSnapshot` 只是兼容旧读取方的
     * 镜像（sql.js / table.js），单一事实来源是 `_transaction`。
     */
    hasActiveTx() {
        return !!this._transaction;
    }

    /**
     * audit13 F/02：READ ONLY 事务内禁止写语句（INSERT/UPDATE/DELETE/DDL）。
     * 各写入口统一调用；只读违例走事务错误码体系（1792）。
     * audit16 D-02/D-07：DDL 分支（ALTER/CREATE INDEX/DROP INDEX/TRUNCATE/RENAME）
     * 与引擎方法（truncate/renameTable/dropIndex）共用这一套守卫，不在两处各写一份。
     */
    _assertWritableTx() {
        if (this._txReadOnly) {
            throw createError('ER_TRANSACTION_READ_ONLY');
        }
    }

    /**
     * 当前活动事务的 WAL 标签（beginTx 路径用 `tx<n>`，begin 路径用 `b<n>`）。
     * 无活动事务时返回 null —— 旧 WAL / 自动提交的写入不带事务标记，回放时视为已提交。
     */
    _currentTxTag() {
        if (this._transaction && this._transaction.txTag) return this._transaction.txTag;
        return null;
    }

    /** 保存点栈（懒建），随事务结束清空 */
    _savepointStackRef() {
        if (!this._savepointStack) this._savepointStack = [];
        return this._savepointStack;
    }

    /** 清除事务结束后的全部事务状态（含镜像字段、保存点栈、失败标记）。 */
    _releaseTxState() {
        this._transaction = null;
        this._txId = undefined;
        this._txSnapshot = null;
        this._savepointStack = [];
        this._txReadOnly = false;
        this._txIsolation = null;
        this._txFailed = false;
        this._txLastError = null;
    }

    /**
     * 两条事务入口共用的事务开启逻辑。SQL `BEGIN`（beginTx）与 JS API `begin()`
     * 都落到这里，保证两条路径面对同一个事务对象、同一套快照与回滚逻辑。
     */
    _beginTxInternal(level, opts = {}, tagPrefix) {
        const readOnly = opts.accessMode === 'READ ONLY';
        const snapshot = this._captureTxSnapshot();
        const autoIncrements = {};
        for (const [name, table] of Object.entries(this._tables)) {
            autoIncrements[name] = table._autoIncrement;
        }
        this._txSeq += 1;
        this._transaction = {
            snapshot,
            autoIncrements,
            level,
            readOnly,
            startedAt: Date.now(),
            txTag: tagPrefix + this._txSeq
        };
        this._txReadOnly = readOnly;
        this._txIsolation = level;
        this._txFailed = false;
        this._txLastError = null;
        this._savepointStack = [];
        // 兼容镜像：旧读取方（sql.js / table.js）仍按 _txId / _txSnapshot 判活动事务。
        this._txId = this._txSeq;
        this._txSnapshot = snapshot;
        this._walWrite({ op: 'begin', tx: this._transaction.txTag, level });
    }

    /**
     * 开始事务（JS API 路径）。
     * @param {string} isolationLevel - 覆盖默认隔离级别（可选）
     */
    begin(isolationLevel, opts = {}) {
        // 与 beginTx() 守卫对齐：两套事务状态互不感知时嵌套开启会双栈并存。
        if (this.hasActiveTx()) throw createError('ER_TRANSACTION_ACTIVE');

        const supported = ['READ_COMMITTED', 'REPEATABLE_READ'];
        if (isolationLevel && !supported.includes(isolationLevel)) {
            throw createError('ER_NOT_SUPPORTED', `Isolation level '${isolationLevel}' is not supported. Use READ_COMMITTED or REPEATABLE_READ.`);
        }
        const level = isolationLevel || this._isolationLevel;
        this._beginTxInternal(level, opts, 'b');
    }

    commit() {
        if (!this.hasActiveTx()) throw createError('ER_NO_TRANSACTION');
        this._walWrite({ op: 'commit', tx: this._transaction.txTag, at: this._transaction.startedAt });
        // 提交即释放全部保存点 —— 它们随事务一起结束
        this._releaseTxState();
        // 不在此处调用 _checkpoint()：_checkpoint() 清空 WAL，但数据可能还未保存。
        // save() 内部会在保存完成后自动调用 _checkpoint()。
        this._markDirtyLegacy();
    }

    rollback() {
        if (!this.hasActiveTx()) throw createError('ER_NO_TRANSACTION');
        const tx = this._transaction;

        if (tx.snapshot) {
            this._restoreTxSnapshot(tx.snapshot);
            // 回滚后的状态必须重新写入 WAL：否则 WAL 里已记录的写入
            // 会在崩溃重放时被重新应用，回滚等于没做。
            for (const name of Object.keys(tx.snapshot)) {
                if (this._tables[name]) this._walLogReplaceTable(name);
            }
        } else {
            // READ_COMMITTED：没有行快照，只能退回自增值
            for (const [name, table] of Object.entries(this._tables)) {
                const v = tx.autoIncrements[name];
                if (v !== undefined) table._autoIncrement = v;
            }
        }

        this._walWrite({ op: 'rollback', tx: tx.txTag, at: tx.startedAt });
        this._releaseTxState();
        this._markDirtyLegacy();
    }

    /**
     * audit16 D-08：标记当前事务内最近一条语句失败。
     * MySQL 口径（语句级回滚、事务仍可继续）：只置可观测失败标记，不阻塞后续语句；
     * 标记在 COMMIT / ROLLBACK 时随事务状态一并清除。
     */
    markTxFailed(err) {
        if (!this.hasActiveTx()) return;
        this._txFailed = true;
        this._txLastError = err || null;
    }

    /** 当前事务状态的可观测快照（供 API / SQL 层区分活动、只读、失败）。 */
    getTransactionState() {
        return {
            active: this.hasActiveTx(),
            readOnly: !!this._txReadOnly,
            failed: !!this._txFailed,
            isolation: this._txIsolation || this._isolationLevel,
            lastError: this._txLastError || null,
            savepoints: this.listSavepoints()
        };
    }

    // ============================================================
    // 保存点（SAVEPOINT / ROLLBACK TO / RELEASE）
    // ============================================================

    /**
     * 建立一个保存点。
     *
     * 语义遵循 SQL 标准：
     *   - 只在事务内有效，COMMIT / ROLLBACK 时全部释放
     *   - 同名保存点覆盖旧的（Postgres 行为），它之后的保存点一并作废
     *   - ROLLBACK TO 之后该保存点**仍然存在**，可以再回滚一次
     *
     * 保存点一律做全量行快照，不看隔离级别 —— 保存点的全部意义就是精确还原，
     * READ_COMMITTED 下若只记自增值，「回滚成功」就是假的。
     */
    savepoint(name) {
        if (!this.hasActiveTx()) {
            throw errorWithHint('ER_NO_TRANSACTION',
                `SAVEPOINT '${name}' requires an active transaction (run BEGIN first)`);
        }
        const sp = String(name == null ? '' : name).trim();
        if (!sp) throw errorWithHint('ER_PARSE_ERROR', 'Savepoint name cannot be empty');

        const list = this._savepointStackRef();
        // 同名覆盖：丢掉它以及它之后的所有保存点
        const dup = list.findIndex(s => s.name.toLowerCase() === sp.toLowerCase());
        if (dup >= 0) list.length = dup;

        list.push({ name: sp, snap: this._captureTxSnapshot(), at: Date.now() });
        return list.length;
    }

    /**
     * 回滚到某个保存点，事务本身继续有效。
     * 该保存点保留（可再次回滚到它），它之后建立的保存点全部丢弃。
     */
    rollbackTo(name) {
        const list = this._requireSavepoints(name, 'ROLLBACK TO SAVEPOINT');
        const idx = this._findSavepoint(list, name);
        const snap = list[idx].snap;
        // 保存点之后才创建、又被回滚掉的表：快照里没有对应项。若不补补偿帧，
        // 提交后崩溃回放会把这些表连同其行重新放出来（audit7 H1-5）。
        const removed = Object.keys(this._tables).filter(n => !snap[n]);
        this._restoreTxSnapshot(snap);
        for (const tableName of removed) {
            this._walWrite({ op: 'dropTable', table: tableName });
        }
        for (const tableName of Object.keys(snap)) {
            if (this._tables[tableName]) this._walLogReplaceTable(tableName);
        }
        list.length = idx + 1;
        this._walWrite({ op: 'rollbackTo', name });
        this._markDirtyLegacy();
        return list.length;
    }

    /** 释放保存点：它和它之后的都作废，但不还原数据 */
    releaseSavepoint(name) {
        const list = this._requireSavepoints(name, 'RELEASE SAVEPOINT');
        const idx = this._findSavepoint(list, name);
        list.length = idx;
        return list.length;
    }

    /** 当前事务里的保存点名（由外到内） */
    listSavepoints() {
        if (!this.hasActiveTx()) return [];
        return this._savepointStackRef().map(s => s.name);
    }

    _requireSavepoints(name, op) {
        if (!this.hasActiveTx()) {
            throw errorWithHint('ER_NO_TRANSACTION',
                `${op} '${name}' requires an active transaction (run BEGIN first)`);
        }
        return this._savepointStackRef();
    }

    _findSavepoint(list, name) {
        const sp = String(name == null ? '' : name).toLowerCase();
        const idx = list.findIndex(s => s.name.toLowerCase() === sp);
        if (idx < 0) {
            const known = list.map(s => s.name).join(', ') || '(none)';
            // 用 MySQL 的错误码 1305（SAVEPOINT xxx does not exist），
            // 后面补上已定义的保存点，省得用户回头翻代码
            const base = ErrorCodes.ER_SP_DOES_NOT_EXIST.msg.replace('%s', String(name));
            throw new JSQL_Error(ErrorCodes.ER_SP_DOES_NOT_EXIST.code,
                `${base} (defined savepoints: ${known})`, { codeKey: 'ER_SP_DOES_NOT_EXIST' });
        }
        return idx;
    }

    inTransaction() {
        return this.hasActiveTx();
    }

    /**
     * 获取当前事务隔离级别
     */
    getIsolationLevel() {
        if (this._transaction) return this._transaction.level;
        if (this._txId !== undefined && this._txSnapshot) return this._txIsolation || this._isolationLevel;
        return this._isolationLevel;
    }

    /**
     * 设置默认事务隔离级别
     * @param {'READ_COMMITTED'|'REPEATABLE_READ'} level
     */
    setIsolationLevel(level) {
        if (!['READ_COMMITTED', 'REPEATABLE_READ'].includes(level)) {
            throw createError('ER_NOT_SUPPORTED', `Isolation level '${level}' is not supported. Use READ_COMMITTED or REPEATABLE_READ.`);
        }
        this._isolationLevel = level;
    }

    // ============================================================
    // 版本历史
    // ============================================================

    /**
     * 保存当前快照
     */
    snapshot(tableName) {
        if (!this._versioning) return;
        const table = this._tables[tableName];
        if (!table) return;
        if (!this._versions[tableName]) this._versions[tableName] = [];

        if (table._rows.length === 0) return;

        const currentHash = bigintJson.stringify(table._rows);
        const versions = this._versions[tableName];
        if (versions.length > 0 && versions[versions.length - 1]._hash === currentHash) return;

        versions.push({
            rows: table._rows.map(r => ({ ...r })),
            timestamp: Date.now(),
            _hash: currentHash
        });
        if (versions.length > this._maxVersions) {
            versions.shift();
        }
    }

    /**
     * 回退到指定版本
     */
    undo(tableName, steps = 1) {
        // S10-05：步数必须为正整数；负数/NaN 此前被当作 0 静默 no-op，仍返回版本长度。
        if (!Number.isInteger(steps) || steps <= 0) {
            throw createError('ER_PARSE_ERROR', 'undo steps must be a positive integer');
        }
        if (!this._versioning) throw createError('ER_NOT_SUPPORTED', 'Versioning is not enabled');
        const versions = this._versions[tableName];
        if (!versions || versions.length < 2) throw createError('ER_NOT_SUPPORTED', 'No versions to undo');
        const table = this._ensureTable(tableName);
        if (!table) throw this._noSuchTable(tableName);

        for (let i = 0; i < steps && versions.length > 1; i++) {
            versions.pop();
            const snapshot = versions[versions.length - 1];
            table._rows = snapshot.rows.map(r => ({ ...r }));
            if (typeof table._markAllRowsDirty === 'function') table._markAllRowsDirty();
            table._autoIncrement = 0;
            for (const row of table._rows) {
                if (table._autoIncrementField && row[table._autoIncrementField] > table._autoIncrement) {
                    table._autoIncrement = row[table._autoIncrementField];
                }
            }
            // #549：行序被快照整体替换后 `_pkIndex` 仍指向删除阶段的下标，
            // 必须和 B-Tree / 二级索引一起重建，否则主键点查命中错误行。
            if (typeof table._rebuildPKIndex === 'function') table._rebuildPKIndex();
            table._rebuildAllBTrees();
            for (const field of Object.keys(table._indexes)) {
                table.createIndex(field);
            }
        }
        this._walWrite({ op: 'undo', table: tableName, steps });
        this._markDirtyLegacy();
        return versions.length;
    }

    getVersions(tableName) {
        // S10-12：返回快照拷贝，外部 push/splice 不再篡改内部版本历史。
        const versions = this._versions[tableName];
        if (!versions) return [];
        return versions.map(v => (v && typeof v === 'object' ? { ...v } : v));
    }

    // ============================================================
    // 变更流 & 响应式
    // ============================================================

    /**
     * 监听变更事件
     * @param {function} callback - (event) => {}  event: { type, table, data, timestamp }
     * @returns {function} 取消监听的函数
     */
    onChange(callback) {
        // S10-11：回调必须为函数；非函数此前被静默入队，广播时在 try/catch 内吞掉、永不生效。
        if (typeof callback !== 'function') {
            throw createError('ER_PARSE_ERROR', 'onChange callback must be a function');
        }
        this._observers.push(callback);
        return () => {
            this._observers = this._observers.filter(cb => cb !== callback);
        };
    }

    _emitChange(type, table, data) {
        const event = { type, table, data, timestamp: Date.now() };
        for (const cb of this._observers) {
            try { cb(event); } catch (e) { /* ignore */ }
        }
    }

    /**
     * 创建变更流（返回异步迭代器）
     */
    createChangeStream() {
        const events = [];
        let resolve = null;
        const unsubscribe = this.onChange(event => {
            events.push(event);
            if (resolve) {
                resolve();
                resolve = null;
            }
        });

        return {
            [Symbol.asyncIterator]() {
                return {
                    next: async () => {
                        while (events.length === 0) {
                            await new Promise(r => resolve = r);
                        }
                        return { value: events.shift(), done: false };
                    }
                };
            },
            close: unsubscribe
        };
    }

    // ============================================================
    // 插件系统
    // ============================================================

    /**
     * 注册插件
     * @param {object|function|string} plugin - { name, version, install(db, ctx), hooks, api, onEvent }、函数或内置插件名
     * @param {object} [opts] - 传给内置插件工厂的配置，例如 db.use('timestamps', { createdField: 'created_at' })
     */
    use(plugin, opts) {
        return applyPlugin(this, plugin, opts);
    }

    /**
     * audit7 H7-55：按插件名从运行中引擎卸载插件（钩子/监听/API/store 一并摘除），
     * 与 use() 对称；返回是否找到并卸载了该插件。
     */
    unuse(pluginName) {
        return unapplyPlugin(this, pluginName);
    }

    _buildCtx(plugin) {
        return buildPluginContext(this, plugin);
    }

    /**
     * P1 修复：{modules:true} 自动加载插件。
     * 1. 通过 ModuleManager 读取 ~/.config/jsql/mod.config，应用已启用的模块
     * 2. 扫描 ~/.jsql/plugins/ 加载 registry 安装的插件
     */
    _loadAutoPlugins() {
        // 1. mod.config 中的模块
        try {
            const { ModuleManager } = require('./mod');
            new ModuleManager().applyTo(this);
        } catch (e) {
            if (process.env.JSQL_DEBUG) console.warn('[database] Failed to load mod.config:', e.message);
        }
        // 2. ~/.jsql/plugins/ 中的 registry 插件
        try {
            this._loadInstalledPlugins();
        } catch (e) {
            if (process.env.JSQL_DEBUG) console.warn('[database] Failed to load installed plugins:', e.message);
        }
    }

    /**
     * 扫描 ~/.jsql/plugins/ 目录，加载已安装的 registry 插件。
     * 兼容两种布局：根级入口文件 + plugins/ 子目录入口文件。
     */
    _loadInstalledPlugins() {
        const os = require('os');
        const fs = require('fs');
        const PLUGIN_DIR = path.join(os.homedir(), '.jsql', 'plugins');
        if (!fs.existsSync(PLUGIN_DIR)) return;
        const entries = fs.readdirSync(PLUGIN_DIR, { withFileTypes: true });
        for (const entry of entries) {
            if (!entry.isDirectory()) continue;
            const dir = path.join(PLUGIN_DIR, entry.name);
            const manifestPath = path.join(dir, 'manifest.json');
            if (!fs.existsSync(manifestPath)) continue;
            let manifest;
            try {
                manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
            } catch { continue; }
            if (manifest.disabled) continue;
            const pluginName = manifest.name || entry.name;
            // 查找入口文件：manifest.main || manifest.entry || 'index.js'
            const entryFile = manifest.main || manifest.entry || 'index.js';
            // 兼容三种布局：
            //   1. entry 是仓库相对路径（如 "plugins/xql/index.js"）且文件在根级 → basename
            //   2. entry 是根级相对路径（如 "index.js"）且文件在根级
            //   3. plugins/ 子目录（旧布局）
            const candidates = [
                path.join(dir, entryFile),
                path.join(dir, entryFile + '.js'),
                path.join(dir, path.basename(entryFile)),
                path.join(dir, path.basename(entryFile) + '.js'),
                path.join(dir, 'plugins', entryFile),
                path.join(dir, 'plugins', entryFile + '.js'),
                path.join(dir, 'plugins', path.basename(entryFile)),
                path.join(dir, 'plugins', path.basename(entryFile) + '.js'),
            ];
            let entryPath = null;
            for (const c of candidates) {
                if (fs.existsSync(c) && fs.statSync(c).isFile()) {
                    entryPath = c;
                    break;
                }
            }
            if (!entryPath) continue;
            try {
                const resolved = require.resolve(entryPath);
                delete require.cache[resolved];
                const plugin = require(resolved);
                if (typeof plugin === 'function') {
                    this.use({ name: pluginName, install: plugin });
                } else if (plugin && typeof plugin === 'object') {
                    if (!plugin.name) plugin.name = pluginName;
                    this.use(plugin);
                }
            } catch (e) {
                if (process.env.JSQL_DEBUG) console.warn('[database] Failed to load plugin', entry.name, e.message);
            }
        }
    }n
    on(event, fn) {
        return registerHook(this, event, fn);
    }

    onEvent(fn) {
        // S10-11：回调必须为函数；非函数此前被静默入队，广播时被 try/catch 吞掉。
        if (typeof fn !== 'function') {
            throw createError('ER_PARSE_ERROR', 'onEvent callback must be a function');
        }
        this._eventListeners.push(fn);
        return this;
    }

    /** 广播事件（插件上下文 / 外部均可调用） */
    emit(eventName, data) {
        this._emit(eventName, data);
        return this;
    }

    /** 主动触发一个钩子（含插件自定义钩子） */
    runHook(hookName, ...args) {
        return this._runHooks(hookName, args);
    }

    /** 取插件对外暴露的 API（由 plugin.api 声明） */
    plugin(name) {
        return getPluginApis(this).get(name) || null;
    }

    _emit(eventName, data) {
        for (const fn of this._eventListeners) {
            try { fn(eventName, data); } catch (e) { /* ignore */ }
        }
        // S10-06：`on(event, fn)` 经 registerHook 落入 `_hooks`。此前只有 'error' 特例
        // 回投钩子，insert/update/delete 等数据事件注册的回调静默 no-op。这里把同名事件
        // 统一回投给 on() 登记的钩子；生命周期钩子（before*/after*）走 _runHooks 独立
        // 路径，事件名不与数据事件冲突，不会双重触发。
        const hooks = this._hooks && this._hooks[eventName];
        if (hooks && hooks.length) {
            for (const entry of hooks) {
                try { entry.fn(data); } catch (e) { /* ignore */ }
            }
        }
    }

    _runHooks(hookName, args) {
        return runHooks(this, hookName, args);
    }

    // ============================================================
    // 统一高层 API（与 Native/WASM 引擎对齐）
    // ============================================================

    _pkOf(table) {
        return table._primaryKey || table._autoIncrementField || null;
    }

    async start() {
        await this._runHooks('onStart', []);
        this._emit('start', {});
        if (this._dirMode && !this._sigInstalled) {
            this._sigInstalled = true;
            Database._installSignalHandler(this);
        }
        return this;
    }

    /**
     * 进程退出时兜底刷盘：拦截 SIGINT/SIGTERM，同步落盘脏表后再退出。
     * 使用静态共享 handler，避免多个数据库实例重复注册/互相覆盖。
     * @private
     */
    static _installSignalHandler(db) {
        if (!Database._signalHandlerInstalled) {
            Database._signalHandlerInstalled = true;
            Database._signalDBs = new Set();
            // audit17 U7-06：宿主进程（serve/server/ui）自己注册了 SIGTERM/SIGINT 优雅关闭
            // 处理器时，本兜底 handler 不能再同步 process.exit —— 否则会抢跑在异步
            // server.close()/ui.stop() 之前退出，db.stop() 的 _releaseLock() 来不及执行，
            // 数据目录残留 *.lock。此时只刷盘/记 meta，退出时机交给宿主 handler。
            const external = new Set();
            for (const sig of ['SIGINT', 'SIGTERM']) {
                if (process.listeners(sig).length > 0) external.add(sig);
            }
            const handler = (sig) => {
                for (const d of Database._signalDBs) {
                    try {
                        if (d._dirMode) {
                            if (d._flushTimer) { clearTimeout(d._flushTimer); d._flushTimer = null; }
                            d._flushDirty();
                            d._saveMeta();
                        }
                    } catch (e) { /* 兜底失败不阻塞退出 */ }
                }
                if (external.has(sig)) return;
                process.exit(128 + (sig === 'SIGINT' ? 2 : 15));
            };
            process.on('SIGINT', handler);
            process.on('SIGTERM', handler);
            Database._signalHandler = handler;
        }
        Database._signalDBs.add(db);
    }

    /** 从进程退出兜底集合移除（stop 时调用） */
    static _uninstallSignalHandler(db) {
        if (Database._signalDBs) Database._signalDBs.delete(db);
    }

    /** 公开别名 */
    static removeSignalHandler(db) {
        if (Database._signalDBs) {
            Database._signalDBs.delete(db);
        }
    }

    /**
     * audit9 A9-H#4：按 schema 白名单剔除表外未知键（幽灵列）。
     * Mongo 文档型集合（_mongoManaged）与空 schema 表不裁剪；钩子追加字段在裁剪之后写入。
     */
    _pruneRowToSchema(table, row) {
        if (!row || typeof row !== 'object' || Array.isArray(row)) return row;
        if (table._mongoManaged) return row;
        const schemaKeys = Object.keys(table._schema || {});
        if (schemaKeys.length === 0) return row;
        const allowed = new Set([...schemaKeys, '_id', '_softDelete', '_deleted', '_deletedAt']);
        const out = {};
        for (const k of Object.keys(row)) {
            if (allowed.has(k)) out[k] = row[k];
        }
        return out;
    }

    /**
     * A22-S15-05：表名绑定访问器。返回一个把表名绑定好的轻量门面，
     * 与文档示例 `db.table('t').insert(row)` 对应；方法仍委托到本实例的
     * 标准 DML 入口，不另存数据副本。
     */
    table(tableName) {
        const db = this;
        return {
            insert: (row, opts) => db.insert(tableName, row, opts),
            insertMany: (rows, opts) => db.insertMany(tableName, rows, opts),
            find: (filter, opts) => db.find(tableName, filter, opts),
            findById: (id) => db.findById(tableName, id),
            count: (filter) => db.count(tableName, filter),
            update: (query, updates) => db.update(tableName, query, updates),
            updateById: (id, data) => db.updateById(tableName, id, data),
            removeWhere: (filter) => db.removeWhere(tableName, filter),
            removeById: (id) => db.removeById(tableName, id),
            delete: (query) => db.delete(tableName, query),
        };
    }

    async insert(tableName, data, opts = {}) {
        this._assertWritableTx();
        // S10-12：显式 null 选项击穿 `= {}` 默认形参，归一为空对象。
        opts = opts || {};
        const table = this._ensureTable(tableName);
        if (!table) throw this._noSuchTable(tableName);
        // S12-10：空数组为 0 行 no-op；null/undefined/原始值等非普通对象必须抛参数错，
        // 不得包成 [undefined]/[null] 写入幻影默认行（与 WASM/NATIVE 绑定层口径一致）。
        if (Array.isArray(data)) {
            if (data.length === 0) return [];
        } else if (data === null || data === undefined || typeof data !== 'object') {
            const got = data === null ? 'null' : typeof data;
            throw new TypeError(`insert(): expected a row object, got ${got}`);
        }
        // #303：beforeInsert 可返回「修改后 data」（PLUGINS.md 契约）。
        // 钩子返回值通过 args 数组原地写回，这里必须读回被替换后的 arr。
        // audit9 A9-H#4：用户入参先按 schema 白名单裁剪，再交给钩子改写。
        const incoming = Array.isArray(data) ? data : [data];
        const hookArgs = [tableName, incoming.map((r) => this._pruneRowToSchema(table, r))];
        if (!(await this._runHooks('beforeInsert', hookArgs))) return [];
        const arr = hookArgs[1];
        const pk = this._pkOf(table);
        // #201：多行 INSERT 走 insertMany，逐行校验全部通过后再统一落库
        // #269：opts.ignore 让可忽略的错误（CHECK 违反等）只跳过该行
        let inserted;
        let ignoreWarnings = [];
        if (arr.length > 1 && typeof table.insertMany === 'function') {
            inserted = table.insertMany(arr, { ignore: opts.ignore === true });
            if (inserted && inserted.warnings) {
                ignoreWarnings = inserted.warnings;
                delete inserted.warnings;
            }
        } else {
            // 单行：Table.insert 在 ignore 模式下返回带 warnings 的空数组（该行被跳过）
            const one = table.insert(arr[0], { ignore: opts.ignore === true });
            if (one && one.warnings) {
                ignoreWarnings = one.warnings;
                inserted = [];
            } else {
                inserted = [one];
            }
        }
        const ids = inserted.map((r, i) => (pk ? r[pk] : table._rows.length - inserted.length + i + 1));
        // #269：把 IGNORE 跳过的行以 warnings 形式带回给上层
        if (ignoreWarnings.length > 0) ids.warnings = ignoreWarnings;
        // WAL 已由 Table.insert() 在写入瞬间逐条落盘（含无主键表的整表镜像）
        this._emit('insert', { table: tableName, count: arr.length, ids });
        await this._runHooks('afterInsert', [tableName, arr, ids]);
        this._markDirty(tableName);
        return ids;
    }

    async flush() {
        if (!(await this._runHooks('beforeFlush', []))) return;
        if (this._dirMode) {
            this._flushDirty();
            this._saveMeta();
            this._checkpoint();
        } else if (!this._memoryMode) {
            this.save();
        }
        await this._runHooks('afterFlush', []);
        return this;
    }

    // audit11 C/02：脏表交给既有调度刷盘，合并同一事件循环窗口内的多次写入，
    // 不强制立刻写全量快照；活动事务内由 commit/rollback 统一结算刷盘。
    scheduleFlush() {
        if (this.hasActiveTx()) return;
        this._scheduleFlush();
    }

    /**
     * 轻量持久化屏障：只把已写入的 WAL 记录 fsync 到磁盘，不写全量快照。
     *
     * 每条记录在写入时已单独 append 并 write() 进内核；默认 fsync 按
     * `walSyncInterval` 窗口合并。需要「此刻就必须抗掉电」时调用本方法，
     * 比 flush()/save()（全量快照）轻得多。
     */
    syncWAL() {
        if (this._walEnabled) this._syncWAL();
        return this;
    }

    _resolveId(table, id) {
        // S10-02：复合主键表按元组逐列归一后匹配，此前元组键既不匹配主键列也不被当行号。
        const compCols = Array.isArray(table._primaryKeys) && table._primaryKeys.length > 1 ? table._primaryKeys : null;
        if (compCols && Array.isArray(id)) {
            if (id.length !== compCols.length) return null;
            return table._rows.find(r => r && compCols.every((c, i) => {
                const k = typeof table._coerceQueryValue === 'function' ? table._coerceQueryValue(c, id[i]) : id[i];
                return r[c] === k;
            })) || null;
        }
        const pk = this._pkOf(table);
        if (pk) {
            // Issue #44：主键查询值按列类型归一（'5' → 5），与索引/insert 保持一致
            const key = typeof table._coerceQueryValue === 'function' ? table._coerceQueryValue(pk, id) : id;
            // 优先走主键索引：行级懒加载下避免为了取一行而把整表读进内存
            if (table._pkIndex) {
                const idx = table._pkIndex.get(key);
                if (idx !== undefined) {
                    const row = table._rows[idx];
                    if (row && (row[pk] === key || row[pk] === id)) return row;
                }
            }
            return table._rows.find(r => r[pk] === key || r[pk] === id) || null;
        }
        // 无主键表：id 是行对象（可能是 find() 返回的浅拷贝）时，用内容匹配代替引用比较。
        // 做法：逐行比对所有字段值是否相等；是数字时当 1-based 行号。
        if (id && typeof id === 'object') {
            const keys = Object.keys(id);
            return table._rows.find(r => keys.every(k => valuesEqual(r[k], id[k]))) || null;
        }
        const idx = Number(id);
        if (!isNaN(idx)) return table._rows[idx - 1] || null;
        return null;
    }

    /**
     * 解析 find() 的排序选项为 [{ field, dir }]。支持三种写法：
     *   - `orderBy`: 字段名（或字段名数组），方向由 `order`（'asc'|'desc'）给出；
     *   - `sort`: nedb 风格 `{ 字段: 1 | -1 }`。
     * 未传任何排序选项时返回空数组，结果保持默认插入序。
     */
    _normalizeFindOrder(opts) {
        const order = [];
        const push = (field, dir) => {
            if (!field || typeof field !== 'string') return;
            const d = String(dir || '').toLowerCase() === 'desc' ? 'desc' : 'asc';
            order.push({ field, dir: d });
        };
        if (opts && opts.sort && typeof opts.sort === 'object' && !Array.isArray(opts.sort)) {
            for (const [k, v] of Object.entries(opts.sort)) push(k, v < 0 ? 'desc' : 'asc');
        }
        if (opts && opts.orderBy != null) {
            const dir = opts.order;
            if (Array.isArray(opts.orderBy)) opts.orderBy.forEach(f => push(f, dir));
            else push(opts.orderBy, dir);
        }
        return order;
    }

    /** 按解析出的排序键排序（NULL：ASC 最前、DESC 最后，与 SQL ORDER BY 口径一致）。 */
    _applyFindOrder(rows, opts) {
        const order = this._normalizeFindOrder(opts);
        if (order.length === 0) return rows;
        return [...rows].sort((a, b) => {
            for (const { field, dir } of order) {
                const va = a[field];
                const vb = b[field];
                const aNull = va === null || va === undefined;
                const bNull = vb === null || vb === undefined;
                if (aNull && bNull) continue;
                if (aNull) return dir === 'asc' ? -1 : 1;
                if (bNull) return dir === 'asc' ? 1 : -1;
                if (va < vb) return dir === 'asc' ? -1 : 1;
                if (va > vb) return dir === 'asc' ? 1 : -1;
            }
            return 0;
        });
    }

    // audit11 C/06：JS Table 哈希索引按 CI 收集候选桶，可安全下推字符串等值。
    get _supportsCiIndex() { return true; }

    async find(tableName, filter, opts = {}) {
        const table = this._ensureTable(tableName);
        if (!table) throw this._noSuchTable(tableName);
        if (!(await this._runHooks('beforeFind', [tableName, { filter, opts }]))) return [];
        const { limit, offset = 0 } = opts;
        // S12-11：与绑定层一致，非法分页参数（负数 / NaN / Infinity）直接抛错，
        // 不再静默放行到 Array.prototype.slice 被隐式转换。
        for (const [name, v] of [['limit', limit], ['offset', offset]]) {
            if (v === undefined || v === null) continue;
            const num = typeof v === 'number' ? v : Number(v);
            if (!Number.isFinite(num) || num < 0) {
                throw new Error(`jsql-neo: ${name} must be a finite non-negative number, got ${v}`);
            }
        }
        // P1-4: 软删除模式下不得泄露已删除行——只看可见行
        let rows = table._applyFilterOptimized(table._getVisibleRows(), filter || {}, opts || {});
        rows = this._applyFindOrder(rows, opts);
        if (limit > 0) rows = rows.slice(offset, offset + limit);
        else if (offset > 0) rows = rows.slice(offset);
        // P1-11: 返回浅拷贝，防止调用方修改影响内部数据
        rows = rows.map(r => ({ ...r }));
        this._touchTable(tableName);
        await this._runHooks('afterFind', [tableName, { filter, opts }, rows]);
        return rows;
    }

    /**
     * 一键把表转成列存（按字段拆成「每列一个数组」）。
     *
     * 适合「批量导入 → 转换 → 反复扫描/聚合」的读多写少场景。
     * `_rows` 始终是权威数据；列存是查询用的派生缓存，任何写入都会让它
     * 失效（下次读取自动回到行存路径），因此不会出现两份数据不一致。
     * 需要重新转换后可再次调用。
     */
    convertToColumnar(tableName) {
        const table = this._ensureTable(tableName);
        if (!table) throw this._noSuchTable(tableName);
        return table.toColumnar();
    }

    /** 把表转回行存（丢弃列存缓存）。 */
    convertToRow(tableName) {
        const table = this._ensureTable(tableName);
        if (!table) throw this._noSuchTable(tableName);
        return table.toRow();
    }

    exists(tableName, filter = {}) {
        const table = this._ensureTable(tableName);
        if (!table) throw this._noSuchTable(tableName);
        this._touchTable(tableName);
        // S10-07：显式 null/undefined 过滤条件归一到 {}，与 find/removeWhere 口径一致。
        return table.exists(filter || {});
    }

    async query(sql, paramsOrOpts, opts) {
        const { executeSQL } = require('./sql');
        if (!(await this._runHooks('beforeQuery', [sql, paramsOrOpts, opts]))) return null;
        // #581：SQL 的 UPDATE 必须拒绝未知 SET 列；mongo 等 API 允许动态加列，
        // 因此只在 SQL 执行期间开启严格列校验（计数器支持嵌套调用）。
        this._sqlStrictColumns = (this._sqlStrictColumns || 0) + 1;
        let result;
        try {
            result = await executeSQL(this, sql, paramsOrOpts, opts);
        } finally {
            this._sqlStrictColumns--;
        }
        await this._runHooks('afterQuery', [sql, paramsOrOpts, opts, result]);
        return result;
    }

    prepare(sql) {
        return require('./prepared').createPrepared(this, sql);
    }

    /**
     * Vector search (v6.12.0): rank rows by distance of `column` to `query`.
     *
     * @param {string} tableName
     * @param {string} column  column holding VECTOR(n) values
     * @param {string|number[]} query  query vector (JSON array string or JS array)
     * @param {{k?: number, metric?: 'cosine'|'l2'|'inner', filter?: object}} [options]
     * @returns {Promise<Array<{row: object, distance: number}>>} sorted ascending by distance
     */
    async vectorSearch(tableName, column, query, options = {}) {
        const { k = 10, metric = 'cosine', filter = null } = options || {};
        const table = this._ensureTable(tableName);
        if (!table) throw this._noSuchTable(tableName);
        const schema = table._schema || {};
        const def = schema[column];
        if (!def) throw createError('ER_BAD_FIELD_ERROR', column, tableName);
        if (String(def.type || '').toLowerCase() !== 'vector') {
            const err = new Error(`Column '${column}' in '${tableName}' is not a VECTOR column`);
            err.code = 'ER_VECTOR_INVALID';
            throw err;
        }
        const rows = await this.find(tableName, filter || {}, { limit: 1e9, offset: 0 });
        return rankVectorRows(rows, column, query, { k, metric, dim: def.vectorDim });
    }

    async findById(tableName, id) {
        const table = this._ensureTable(tableName);
        if (!table) throw this._noSuchTable(tableName);
        if (!(await this._runHooks('beforeFind', [tableName, { id }]))) return null;
        const row = this._resolveId(table, id);
        // P1-4: 软删除行对普通读取不可见
        if (row && row._deleted) return null;
        // P1-11: 返回浅拷贝，防止调用方修改影响内部数据
        const result = row ? { ...row } : null;
        this._touchTable(tableName);
        await this._runHooks('afterFind', [tableName, { id }, result]);
        return result;
    }

    async findByIds(tableName, ids) {
        const table = this._ensureTable(tableName);
        if (!table) throw this._noSuchTable(tableName);
        // S10-04：入参必须为数组，非数组此前在 .map 上抛裸 TypeError。
        if (!Array.isArray(ids)) {
            throw createError('ER_PARSE_ERROR', 'findByIds: ids must be an array');
        }
        if (!(await this._runHooks('beforeFind', [tableName, { ids }]))) return null;
        // P1-4: 过滤掉软删除行；P1-11: 返回浅拷贝
        const rows = ids.map(id => this._resolveId(table, id)).filter(r => r !== null && !r._deleted).map(r => ({ ...r }));
        this._touchTable(tableName);
        await this._runHooks('afterFind', [tableName, { ids }, rows]);
        return rows;
    }

    findByIdsRaw(tableName, ids) {
        return this.findByIds(tableName, ids);
    }

    async count(tableName, filter) {
        const table = this._ensureTable(tableName);
        if (!table) throw this._noSuchTable(tableName);
        if (!(await this._runHooks('beforeCount', [tableName, filter]))) return 0; // #383 钩子中止按数字契约兜底
        // P1-4: 软删除模式下只统计可见行
        // #334：api-reference.md 承诺 count(table, filter) 按条件计数，第二参数此前被丢弃。
        // 这里复用 find 的过滤路径（_applyFilterOptimized），保证与 find 语义一致。
        const visible = table._softDelete ? table._getVisibleRows() : table._rows;
        const n = filter && Object.keys(filter).length
            ? table._applyFilterOptimized(visible, filter).length
            : visible.length;
        this._touchTable(tableName);
        await this._runHooks('afterCount', [tableName, n]);
        return n;
    }

    /**
     * #418：单条更新的公共写入内核（类型/NOT NULL/唯一/外键/CHECK 校验 + 索引同步），
     * 供 updateById / updateByIds 复用。批量路径此前只跑 CHECK 就 Object.assign，
     * 绕过了类型、NOT NULL、唯一冲突、外键校验与主键/唯一索引维护，导致 pkIndex
     * 与行不一致、非法约束数据落库。返回 { row, validated }；行不存在或已软删返回 null。
     */
    /**
     * S10-08：更新载荷必须是普通对象；null/undefined/数组/标量在建写前结构化拒绝。
     */
    _validateUpdatePayload(data) {
        if (data === null || data === undefined || typeof data !== 'object' || Array.isArray(data)) {
            throw createError('ER_PARSE_ERROR', 'Update payload must be a plain object');
        }
        return data;
    }

    _applyUpdateToRow(table, id, data) {
        // P1-9: 先做类型校验再更新
        this._validateUpdatePayload(data);
        // 空载荷不写索引、不计成功变更。
        if (Object.keys(data).length === 0) return null;

        // A23-S12-08：更新负载按 schema 白名单裁剪，未声明字段不并入行（与绑定层核心口径一致）。
        const validated = table._pruneUpdatesToSchema
            ? table._pruneUpdatesToSchema(table._validateDataTypes({ ...data }, true))
            : table._validateDataTypes({ ...data }, true);
        const row = this._resolveId(table, id);
        // P1-4: 软删除行不可更新
        if (!row || row._deleted) return null;
        // #581：SQL UPDATE 的 SET 左侧列必须属于目标表（与 INSERT 的未知列
        // 校验对齐）。只在 SQL 执行路径开启，mongo 等 API 仍可动态加列。
        if (this._sqlStrictColumns > 0) {
            const schema = table._schema || {};
            for (const field of Object.keys(data || {})) {
                if (!Object.prototype.hasOwnProperty.call(schema, field)) {
                    throw createError('ER_BAD_FIELD_ERROR', field, 'field list');
                }
            }
        }
        // 改主键/唯一列时要先确认新值不与其它行冲突。
        // 注意：UNIQUE 列记录在 table._cachedUniqueFields（不是 _indexes），
        // 逐行比对即可，未建索引时也能正确拦截。
        const pk = this._pkOf(table);
        // #548：主键改写时记下旧值，调用方需为旧主键补一条 WAL removeRows，
        // 否则崩溃回放只会追加新行，旧主键成为幽灵行复活。
        const pkChanged = !!(pk
            && Object.prototype.hasOwnProperty.call(validated, pk)
            && validated[pk] !== row[pk]);
        let oldPk;
        const uniq = (table._cachedUniqueFields || []).filter(f => f !== pk);
        for (const field of [pk, ...uniq]) {
            if (!field || !Object.prototype.hasOwnProperty.call(validated, field)) continue;
            const nv = validated[field];
            if (nv === row[field]) continue;          // 值没变，不算冲突
            // #245：唯一性判定必须与等值比较同一口径（默认大小写不敏感），
            // 改用 Table 层的折叠键判定。
            const clash = typeof table._uniqueConflictRow === 'function'
                ? table._uniqueConflictRow(field, nv, row)
                : table._rows.find(r => r !== row && r[field] === nv);
            if (clash) throw createError('ER_DUP_ENTRY', String(nv), field);
        }
        // 外键：改主键时按 ON UPDATE 传播到引用它的子表；改自身外键列时校验引用存在。
        if (pk && Object.prototype.hasOwnProperty.call(validated, pk) && validated[pk] !== row[pk]) {
            table._propagatePKUpdate(row[pk], validated[pk]);
        }
        if (table._foreignKeys && table._foreignKeys.length) {
            table._validateForeignKeys({ ...row, ...validated });
        }
        // #250：与 db.update() 走同一套约束校验（NOT NULL / required）。
        if (typeof table._validateConstraints === 'function') {
            const rowIdx = table._rows.indexOf(row);
            table._validateConstraints({ ...row, ...validated }, rowIdx);
        }
        // CHECK 约束（Issue #70）
        if (typeof table._enforceChecks === 'function') {
            table._enforceChecks({ ...row, ...validated });
        }
        // #234：复合唯一索引在 UPDATE 路径上同样必须校验
        if (typeof table._checkCompositeUnique === 'function') {
            table._checkCompositeUnique({ ...row, ...validated }, table._rows.indexOf(row));
        }
        // 改主键/唯一值时索引必须同步：否则 _pkIndex 还指向旧值，
        // 后续 FK 校验 findOne({id:新值}) 查不到刚更新的父行。
        {
            // 优先用主键索引定位，避免行级懒加载时 indexOf 把前面的行全部读进内存
            let rowIndex = -1;
            if (pk && table._pkIndex) {
                const oldKey = typeof table._coerceQueryValue === 'function'
                    ? table._coerceQueryValue(pk, row[pk]) : row[pk];
                const i = table._pkIndex.get(oldKey);
                if (i !== undefined && table._rows[i] === row) rowIndex = i;
            }
            if (rowIndex === -1) rowIndex = table._rows.indexOf(row);
            oldPk = pk ? row[pk] : undefined;
            if (rowIndex !== -1) table._removeFromIndexes(rowIndex, row);
            Object.assign(row, validated);
            if (rowIndex !== -1) table._addToIndexes(rowIndex, row);
            if (typeof table._markRowDirty === 'function') table._markRowDirty(row, oldPk);
        }
        return { row, validated, oldPk: pkChanged ? oldPk : undefined };
    }

    async updateById(tableName, id, data) {
        this._assertWritableTx();
        const table = this._ensureTable(tableName);
        if (!table) throw this._noSuchTable(tableName);
        // #303：beforeUpdate 可返回「修改后 data」（PLUGINS.md 契约），
        // 写回后必须用改写后的值继续。
        const hookArgs = [tableName, id, data];
        if (!(await this._runHooks('beforeUpdate', hookArgs))) return { ok: false, error: 'aborted' }; // #383
        data = hookArgs[2];
        const applied = this._applyUpdateToRow(table, id, data);
        if (!applied) return { ok: false, error: 'not found' };
        const { row, validated, oldPk } = applied;
        // #548：先撤销旧主键，再写入新行；否则回放后旧键复活成幽灵行。
        if (oldPk !== undefined) {
            this._walLogRemove(tableName, [{ [this._pkOf(table)]: oldPk }]);
        }
        this._walLogUpsert(tableName, [row]);
        this._emit('update', { table: tableName, id, data: validated });
        await this._runHooks('afterUpdate', [tableName, id, validated, { ok: true }]);
        this._markDirty(tableName);
        return { ok: true };
    }

    async updateByIds(tableName, entries) {
        this._assertWritableTx();
        const table = this._ensureTable(tableName);
        if (!table) throw this._noSuchTable(tableName);
        // S10-04：入参必须为数组，非数组此前在 .map 上抛裸 TypeError。
        if (!Array.isArray(entries)) {
            throw createError('ER_PARSE_ERROR', 'updateByIds: entries must be an array');
        }
        const pairs = entries.map(([id, data]) => [id, data]);
        if (!(await this._runHooks('beforeUpdate', [tableName, pairs]))) return { ok: false, count: 0, error: 'aborted' }; // #383
        let count = 0;
        const changed = [];
        const oldPkRows = [];
        const pk = this._pkOf(table);
        for (const [id, data] of pairs) {
            const applied = this._applyUpdateToRow(table, id, data);
            if (applied) {
                changed.push(applied.row);
                if (applied.oldPk !== undefined && pk) oldPkRows.push({ [pk]: applied.oldPk });
                count++;
            }
        }
        if (oldPkRows.length) this._walLogRemove(tableName, oldPkRows);
        if (changed.length) this._walLogUpsert(tableName, changed);
        this._emit('update', { table: tableName, entries: pairs, result: { ok: true, count } });
        await this._runHooks('afterUpdate', [tableName, pairs, { ok: true, count }]);
        this._markDirty(tableName);
        return { ok: true, count };
    }

    async removeById(tableName, id) {
        this._assertWritableTx();
        const table = this._ensureTable(tableName);
        if (!table) throw this._noSuchTable(tableName);
        if (!(await this._runHooks('beforeDelete', [tableName, id]))) return { ok: false, error: 'aborted' }; // #383
        // S10-02：复合主键表同样走 Table.removeById 的元组点删路径。
        const hasPk = table._primaryKey
            || (Array.isArray(table._primaryKeys) && table._primaryKeys.length > 1);
        if (hasPk) {
            const removed = table.removeById(id);
            if (removed === 0) return { ok: false, error: 'not found' };
            // WAL 由 Table.removeById() 记录
            this._emit('delete', { table: tableName, id });
            await this._runHooks('afterDelete', [tableName, id, { ok: true }]);
            this._markDirty(tableName);
            return { ok: true };
        }
        const idx = table._rows.findIndex(r => r === this._resolveId(table, id));
        if (idx === -1) return { ok: false, error: 'not found' };
        table._rows.splice(idx, 1);
        table._rebuildPKIndex();
        table._rebuildAllBTrees();
        for (const field of Object.keys(table._indexes)) table.createIndex(field);
        this._walLogReplaceTable(tableName);
        this._emit('delete', { table: tableName, id });
        await this._runHooks('afterDelete', [tableName, id, { ok: true }]);
        this._markDirty(tableName);
        return { ok: true };
    }

    async removeByIds(tableName, ids) {
        this._assertWritableTx();
        const table = this._ensureTable(tableName);
        if (!table) throw this._noSuchTable(tableName);
        // S10-04：入参必须为数组，非数组此前在 for...of 上抛 not iterable。
        if (!Array.isArray(ids)) {
            throw createError('ER_PARSE_ERROR', 'removeByIds: ids must be an array');
        }
        if (!(await this._runHooks('beforeDelete', [tableName, ids]))) return { ok: false, count: 0, error: 'aborted' }; // #383
        let removed = 0;
        if (table._primaryKey) {
            for (const id of ids) removed += table.removeById(id);
        } else {
            // 无主键表没有稳定的行标识，P1-11 后 find() 返回浅拷贝（{...r}），
            // 对象引用与 table._rows 里的原对象不同，不能用 Set.has(row) 做引用匹配。
            // _resolveId 对无主键表做 table._rows[id-1]，传入对象时 id-1=NaN → undefined。
            // 所以这里对对象 id 做深度相等匹配，对值 id 走 _resolveId（1-based 行号）。
            const seen = new Set();
            const targetRows = [];
            for (const id of ids) {
                let rowIndex;
                if (id && typeof id === 'object') {
                    // id 是行对象（find() 返回的浅拷贝），用深度相等匹配
                    rowIndex = table._rows.findIndex(r => _rowDeepEqual(r, id));
                } else {
                    // id 是值（1-based 行号），_resolveId 能处理
                    const original = this._resolveId(table, id);
                    if (original) rowIndex = table._rows.indexOf(original);
                }
                if (rowIndex >= 0 && !seen.has(rowIndex)) {
                    seen.add(rowIndex);
                    targetRows.push(table._rows[rowIndex]);
                }
            }
            // audit13 D/01：无主键表删除同样走 Table 级链路，触发外键级联与 afterRemove 钩子。
            removed = table._removeRows(targetRows, {});
            table._rebuildPKIndex();
            table._rebuildAllBTrees();
            for (const field of Object.keys(table._indexes)) table.createIndex(field);
        }
        this._emit('delete', { table: tableName, ids, result: { ok: true, count: removed } });
        await this._runHooks('afterDelete', [tableName, ids, { ok: true, count: removed }]);
        this._markDirty(tableName);
        return { ok: true, count: removed };
    }

    async removeWhere(tableName, filter) {
        this._assertWritableTx();
        const table = this._ensureTable(tableName);
        if (!table) throw this._noSuchTable(tableName);
        if (!(await this._runHooks('beforeDelete', [tableName, [filter]]))) return { ok: true, count: 0 };
        // audit13 D/01：走 Table 级删除链路（`_removeRows`），触发外键 CASCADE 与
        // afterRemove 表级触发器；此前直滤 `_rows` 绕过级联/钩子，子表行悬空。
        const matched = table._applyFilter(table._getVisibleRows(), filter || {});
        const removed = table._removeRows(matched, filter || {});
        this._emit('delete', { table: tableName, ids: [], result: { ok: true, count: removed } });
        await this._runHooks('afterDelete', [tableName, [filter], { ok: true, count: removed }]);
        this._markDirty(tableName);
        return { ok: true, count: removed };
    }

    /**
     * audit11 E/08：按条件硬删除，NeDB 语义的 `remove(query, options)` 写路径。
     * 与既有 `removeWhere` 同口径：只匹配可见行（软删除行不被硬删波及）。
     * - `options.multi === true`：删除全部匹配行；缺省（`multi:false`）只删第一条匹配。
     * - `query` 为 `{}` 时：`multi` 下清空整表可见行；`multi:false` 只删首行。
     * 返回 `{ ok, count }`，与 `removeWhere` 结果形状一致。
     */
    async remove(tableName, query = {}, options = {}) {
        this._assertWritableTx();
        const table = this._ensureTable(tableName);
        if (!table) throw this._noSuchTable(tableName);
        if (!(await this._runHooks('beforeDelete', [tableName, [query, options]]))) return { ok: true, count: 0 };
        const multi = !!(options && options.multi === true);
        const matched = table._applyFilterOptimized(table._getVisibleRows(), query || {});
        const targets = multi ? matched : matched.slice(0, 1);
        // audit13 D/01：同样走 Table 级删除链路，触发外键 CASCADE 与 afterRemove 钩子。
        const removed = table._removeRows(targets, query || {});
        this._emit('delete', { table: tableName, query, result: { ok: true, count: removed } });
        await this._runHooks('afterDelete', [tableName, [query, options], { ok: true, count: removed }]);
        this._markDirty(tableName);
        return { ok: true, count: removed };
    }

    /**
     * audit11 E/08：按条件软删除（标记 `_deleted` / `_deletedAt`），NeDB 语义的
     * `softDelete(query, options)` 写路径。标记后的行默认不在 `find` / `count` 可见
     * 视图内（与 #713 引入的 `includeSoftDeleted` 既有口径一致），可经表级
     * `restore(query)` 恢复。表未开启软删除（schema 未声明 `_softDelete`）时，
     * 由 Table.removeSoft 抛 `ER_NOT_SUPPORTED`。`options` 与 `remove` 同签名保留，
     * 供后续扩展；当前按匹配结果整组标记。
     * 返回 `{ ok, count }`。
     */
    async softDelete(tableName, query = {}, options = {}) {
        this._assertWritableTx();
        const table = this._ensureTable(tableName);
        if (!table) throw this._noSuchTable(tableName);
        if (!(await this._runHooks('beforeDelete', [tableName, [query, options]]))) return { ok: true, count: 0 };
        const count = table.removeSoft(query || {});
        this._emit('delete', { table: tableName, query, soft: true, result: { ok: true, count } });
        await this._runHooks('afterDelete', [tableName, [query, options], { ok: true, count }]);
        this._markDirty(tableName);
        return { ok: true, count };
    }

    /**
     * ALTER TABLE ADD COLUMN：在既有表上追加一列，委托表级 Table.addColumn。
     * 对齐 index.d.ts 基类 JSQL 声明的 `addColumn(table, name, def)`；def 可为
     * 列定义对象或类型简写字符串。
     */
    async addColumn(tableName, field, definition, position) {
        this._assertWritableTx();
        const table = this._ensureTable(tableName);
        if (!table) throw this._noSuchTable(tableName);
        const def = typeof definition === 'string' ? { type: definition } : { ...(definition || {}) };
        table.addColumn(field, def, position);
        this._emit('addColumn', { table: tableName, field, definition: def });
        this._markDirty(tableName);
        return def;
    }

    // purge：硬删已软删除的行（只匹配 _deleted 行），与 removeWhere 可见行口径互补。
    async purgeWhere(tableName, filter) {
        this._assertWritableTx();
        const table = this._ensureTable(tableName);
        if (!table) throw this._noSuchTable(tableName);
        if (typeof table.purge !== 'function') return { ok: true, count: 0 };
        const removed = table.purge(filter || {});
        if (removed > 0) this._markDirty(tableName);
        return { ok: true, count: removed };
    }
    async insertMany(tableName, items, opts = {}) {
        this._assertWritableTx();
        // S10-12：显式 null 选项归一为空对象。
        opts = opts || {};
        const table = this._ensureTable(tableName);
        if (!table) throw this._noSuchTable(tableName);
        const arr = (Array.isArray(items) ? items : [items]).map((r) => this._pruneRowToSchema(table, r));
        if (!(await this._runHooks('beforeInsert', [tableName, arr]))) return [];
        // #269：opts.ignore → 可忽略的错误降级为 warning，只跳过该行
        const inserted = table.insertMany(arr, { ignore: opts.ignore === true });
        // WAL 由 Table.insertMany() 记录
        this._emit('insert', { table: tableName, count: arr.length });
        await this._runHooks('afterInsert', [tableName, arr, inserted]);
        this._markDirty(tableName);
        return inserted;
    }

    async update(tableName, query, updates) {
        this._assertWritableTx();
        const table = this._ensureTable(tableName);
        if (!table) throw this._noSuchTable(tableName);
        // S10-07：显式 null/undefined 过滤条件归一到 {}，与 find/removeWhere 口径一致。
        query = query || {};
        if (!(await this._runHooks('beforeUpdate', [tableName, query, updates]))) return 0;
        const count = table.update(query, updates);
        // WAL 由 Table.update() 记录
        this._emit('update', { table: tableName, query, count });
        await this._runHooks('afterUpdate', [tableName, query, updates, count]);
        this._markDirty(tableName);
        return count;
    }

    async delete(tableName, query = {}) {
        this._assertWritableTx();
        const table = this._ensureTable(tableName);
        if (!table) throw this._noSuchTable(tableName);
        if (!(await this._runHooks('beforeDelete', [tableName, query]))) return 0;
        // S10-07：显式 null/undefined 过滤条件归一到 {}。
        const count = table.remove(query || {});
        this._emit('delete', { table: tableName, query, count });
        await this._runHooks('afterDelete', [tableName, query, count]);
        this._markDirty(tableName);
        return count;
    }

    truncate(tableName) {
        this._assertWritableTx();
        const table = this._ensureTable(tableName);
        if (!table) throw this._noSuchTable(tableName);
        // #206：被外键引用的父表禁止 TRUNCATE（MySQL 1701），也不应触发级联
        if (this._foreignReferencingRows(tableName).length > 0) {
            throw createError('ER_TRUNCATE_ILLEGAL_FK', tableName);
        }
        // S11-12：广播 beforeTruncate（HOOKS 清单已声明，此前只有 afterTruncate）。
        this._runHooks('beforeTruncate', [tableName]);
        // WAL 由 Table.truncate() 记录整表镜像
        const count = table.truncate();
        this._emit('delete', { table: tableName, count });
        this._markDirty(tableName);
        // #531：TRUNCATE 是整表变更，通知插件（如 xql 缓存）失效。
        // 钩子回调为同步标记时会在调用处立即执行，无需改本方法的同步契约。
        this._runHooks('afterTruncate', [tableName]);
        return count;
    }

    /** 关闭懒加载行缓存持有的各表 .jsql 句柄（flush 路径 keepHandleOpen 故意留着）。
     *  不关的话：Windows 上 stop/close 后目录删不掉（delete-pending 残留，CI 实测
     *  ENOTEMPTY/EPERM），POSIX 上每次泄漏一枚 fd。 */
    _closeRowCaches() {
        for (const t of Object.values(this._tables)) {
            if (t && typeof t._detachRowCache === 'function') t._detachRowCache();
        }
    }

    async stop() {
        await this._runHooks('onStop', []);
        this._emit('stop', {});
        // 内存监控定时器：stop() 此前从不清理，重复创建/销毁实例会堆积定时器
        if (this._monitorTimer) { clearInterval(this._monitorTimer); this._monitorTimer = null; }
        if (this._dirMode) {
            if (this._flushTimer) { clearTimeout(this._flushTimer); this._flushTimer = null; }
            try {
                this._flushDirty();
                this._saveMeta();
                this._checkpoint();
            } catch (e) { this._emit('error', { kind: 'shutdownFlush', error: e }); }
            this._closeRowCaches();
        } else if (!this._memoryMode) {
            // 正常关闭时做一次快照检查点，缩短下次启动的回放时间
            try { this.save(); } catch (e) { this._emit('error', { kind: 'shutdownSave', error: e }); }
        }
        if (this._sigInstalled) {
            this._sigInstalled = false;
            Database._uninstallSignalHandler(this);
        }
        // 兜底：合并窗口内可能还有未 fsync 的 WAL 记录（例如 save() 抛错被吞掉），
        // 关闭实例前必须补齐，否则掉电会丢失这段已返回成功的写入。
        this._walCloseFd();
        // #295：stop() 表示本实例停止写入，必须释放文件锁，否则同路径再打开会误报占用
        this._releaseLock();
        return this;
    }

    // ============================================================
    // 迁移
    // ============================================================

    /**
     * 注册迁移
     * @param {object} migration - { version, name, up(db), down(db) }
     */
    addMigration(migration) {
        // S10-10：迁移必须为 { version:number, up():fn, down?:fn } 形状；null/undefined/
        // 非对象、version 缺失/非有限数值、up 非函数在注册时结构化拒绝，避免 sort/执行阶段裸抛 TypeError。
        if (migration === null || migration === undefined || typeof migration !== 'object' || Array.isArray(migration)) {
            throw createError('ER_PARSE_ERROR', 'Migration must be an object with a numeric version and an up() function');
        }
        if (typeof migration.version !== 'number' || !Number.isFinite(migration.version)) {
            throw createError('ER_PARSE_ERROR', 'Migration version must be a finite number');
        }
        if (typeof migration.up !== 'function') {
            throw createError('ER_PARSE_ERROR', 'Migration up() must be a function');
        }
        if (migration.down !== undefined && typeof migration.down !== 'function') {
            throw createError('ER_PARSE_ERROR', 'Migration down() must be a function');
        }
        // audit16 J-11：迁移版本号必须唯一。重复 version 会让「回退到某版本」的边界语义不唯一，
        // 同版本多条迁移只靠注册先后排序，注册顺序一变结果就变；注册前查重并抛错。
        const dup = this._migrations.find((m) => m.version === migration.version);
        if (dup) {
            const name = dup.name ? ` (already registered as '${dup.name}')` : '';
            throw new Error(`addMigration: duplicate migration version ${migration.version}${name}; migration versions must be unique`);
        }
        this._migrations.push(migration);
        this._migrations.sort((a, b) => a.version - b.version);
    }

    /**
     * 执行迁移到指定版本
     */
    async migrate(targetVersion) {
        const current = this._getCurrentVersion();
        if (targetVersion === undefined) {
            targetVersion = this._migrations.length > 0
                ? this._migrations[this._migrations.length - 1].version
                : 0;
        }

        if (targetVersion > current) {
            for (const m of this._migrations) {
                if (m.version > current && m.version <= targetVersion) {
                    const before = new Set([
                        ...Object.keys(this._tables),
                        ...(this._dirMode ? Object.keys(this._meta.tables) : [])
                    ]);
                    // audit13 C/02：快照既有表的列/索引登记；up() 中途失败时，除新建表外，
                    // 本次对既有表加的列/索引也要一并回滚，否则残留列会让重跑 migrate
                    // 撞 1060 duplicate column，现场不可自愈。
                    const snapshot = {};
                    for (const n of Object.keys(this._tables)) {
                        const t = this._tables[n];
                        if (!t) continue;
                        snapshot[n] = {
                            columns: Object.keys(t._schema || {}),
                            indexes: Object.keys(t._indexes || {}),
                            unique: (t._uniqueIndexes || []).map(u => u.key),
                            // audit14 C-01：快照既有表 up() 前的行集合，失败补偿时回滚数据行。
                            rows: (t._rows || []).map(r => ({ ...r })),
                        };
                    }
                    try {
                        // 迁移函数内部可能走异步 createTable，必须 await 到表登记完成
                        await m.up(this);
                    } catch (err) {
                        // audit14 C-01：既有表先回滚本次 up() 写入的数据行，恢复到快照行集合。
                        // 此前补偿只清 schema，已插入的种子行残留，重跑 migrate 撞 1062 duplicate entry。
                        for (const n of Object.keys(this._tables)) {
                            const snap = snapshot[n];
                            const t = this._tables[n];
                            if (!snap || !t || !Array.isArray(snap.rows)) continue;
                            try {
                                t._loadRows(snap.rows.map(r => ({ ...r })));
                            } catch (_) { /* 补偿失败不掩盖原始错误 */ }
                        }
                        // 既有表：回滚本次新增的列与索引登记（补偿失败不掩盖原始错误）。
                        for (const n of Object.keys(this._tables)) {
                            const snap = snapshot[n];
                            const t = this._tables[n];
                            if (!snap || !t) continue;
                            try {
                                const addedCols = Object.keys(t._schema || {})
                                    .filter(c => !snap.columns.includes(c));
                                for (const c of addedCols) {
                                    try { t.dropColumn(c); } catch (_) { /* 补偿失败不掩盖原始错误 */ }
                                }
                                for (const f of Object.keys(t._indexes || {})
                                    .filter(f => !snap.indexes.includes(f))) {
                                    try { delete t._indexes[f]; delete t._btrees[f]; } catch (_) { /* 同上 */ }
                                }
                                if (Array.isArray(t._uniqueIndexes)) {
                                    t._uniqueIndexes = t._uniqueIndexes
                                        .filter(u => snap.unique.includes(u.key));
                                }
                                if (typeof t._persistSchemaChange === 'function') {
                                    try { t._persistSchemaChange(); } catch (_) { /* 同上 */ }
                                }
                            } catch (_) { /* 补偿失败不掩盖原始错误 */ }
                        }
                        // 本次迁移新建的表同样清掉，保证重跑可重试。
                        const created = [
                            ...Object.keys(this._tables),
                            ...(this._dirMode ? Object.keys(this._meta.tables) : [])
                        ].filter(n => !before.has(n));
                        for (const n of created) {
                            try { await this.dropTable(n); } catch (_) { /* 补偿失败不掩盖原始错误 */ }
                        }
                        throw err;
                    }
                    await this._setCurrentVersion(m.version);
                }
            }
        } else if (targetVersion < current) {
            for (const m of [...this._migrations].reverse()) {
                if (m.version <= current && m.version > targetVersion) {
                    await m.down(this);
                    // 回退后的当前版本取「严格小于本迁移 version 的最大已注册迁移 version」；
                    // 版本号不连续时不能假设 m.version - 1（否则中间补丁迁移会被静默跳过）。
                    const prevVersion = this._migrations
                        .filter(x => x.version < m.version)
                        .reduce((max, x) => Math.max(max, x.version), 0);
                    await this._setCurrentVersion(prevVersion);
                }
            }
        }
    }

    _getCurrentVersion() {
        // disk/hybrid 目录模式表是懒加载的：重启后 __meta__ 可能只在磁盘注册表
        // （_meta.tables）里、尚未装载进 _tables。直接读 _tables 会把已持久化的
        // 版本号误判为 0，这里先懒装载再读取。
        const meta = this._tables['__meta__']
            || (this._dirMode ? this._ensureTable('__meta__') : null);
        return meta ? (meta.findOne({ key: 'version' })?.value || 0) : 0;
    }

    async _setCurrentVersion(version) {
        if (!this._tables['__meta__']) {
            // 目录模式：__meta__ 可能已在磁盘注册表中（懒加载未触达），先装载复用，
            // 不要对已落盘存在的表重复 createTable，否则撞 ER_TABLE_EXISTS_ERROR(1050)。
            const existing = this._dirMode ? this._ensureTable('__meta__') : null;
            if (!existing) {
                // createTable 是异步的（内部先跑 beforeCreateTable 钩子再 _createTableSync
                // 登记到 this._tables）；不 await 就会在 __meta__ 未注册时直接读 upsert。
                await this.createTable('__meta__', {
                    key: { type: 'string', primaryKey: true },
                    value: { type: 'any' }
                });
            }
        }
        this._tables['__meta__'].upsert({ key: 'version', value: version });
    }

    // ============================================================
    // 备份与恢复
    // ============================================================

    // 单表行集合内容校验和（sha256 hex）；bigint 行经 bigintJson 归一后再摘要，
    // 保证同一批行在备份与自查两侧算出的摘要一致。
    _checksumRows(rows) {
        const h = crypto.createHash('sha256');
        h.update(bigintJson.stringify(rows || []));
        return h.digest('hex');
    }

    backup(filePath, options = {}) {
        // 目录/混合模式表是懒加载的：先按 meta 注册表把未触达的表载入内存，
        // 否则备份只遍历 _tables 会把没访问过的整表漏掉（备份可整体为空）。
        if (this._dirMode) this._ensureAllTablesLoaded();
        // S10-11：backup 是整库快照，历史口径保留软删除行；显式传
        // includeSoftDeleted:false 仍可剔除。export() 默认口径已与 migrate 对齐。
        const tables = this.export({ includeSoftDeleted: true, ...options });
        // 随行数据一起持久化表结构约束（主键/自增/必填/默认值/唯一/索引列清单）与
        // 可序列化的 SQL 视图 AST；旧版备份只存行数组，还原后约束与视图全部丢失。
        const schema = {};
        for (const [name, table] of Object.entries(this._tables)) {
            if (name === '__meta__') continue;
            schema[name] = table._persistedSchema();
        }
        const views = [];
        for (const [key, view] of Object.entries(this._views || {})) {
            if (!view || typeof view !== 'object' || !view.select) continue;
            views.push({ name: view.name || key, columns: view.columns || null, select: view.select });
        }
        // D/06：持久化触发器可表达定义（名称/时机/事件/目标表/钩子名）；回调闭包
        // 不可跨进程序列化，不写入备份。
        const triggers = Object.entries(this._triggers || {}).map(([name, t]) => ({
            name,
            timing: t.timing || null,
            event: t.event,
            table: t.table,
            hookName: t.hookName
        }));
        // D/08：每表行数清单 + 内容校验和，供 restore 汇总与 verifyBackup() 自查。
        const rowCounts = {};
        const checksums = {};
        for (const [name, rows] of Object.entries(tables)) {
            rowCounts[name] = rows.length;
            checksums[name] = this._checksumRows(rows);
        }
        const data = {
            __jsql_backup__: 1,
            // D/07：携带当前迁移版本号，恢复时写回目标库 __meta__。
            version: this._getCurrentVersion(),
            schema, views, triggers, rowCounts, checksums, tables,
            // 显式命名索引的登记信息（名称/表/列/唯一性），恢复后 SHOW INDEX
            // 与 DROP INDEX 才能按原名工作。
            indexes: Object.values(this._serializeIndexRegistry())
        };
        const json = this._options.pretty
            ? bigintJson.stringify(data, 2)
            : bigintJson.stringify(data);
        this._writeFile(filePath, json);
        return filePath;
    }

    restore(filePath) {
        this._assertWritableTx();
        if (!fs.existsSync(filePath)) {
            throw createError('ER_FILE_NOT_FOUND', filePath);
        }
        const json = this._readFile(filePath);
        const raw = bigintJson.parse(json);
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
            throw createError('ER_PARSE_ERROR', 'Backup must be an object keyed by table name');
        }
        // 兼容旧版扁平备份（{ table: rows }）；新版信封把 schema / views / tables 分开存放。
        let data = raw;
        let schemaMap = null;
        let views = null;
        if (raw.__jsql_backup__ && raw.tables && typeof raw.tables === 'object' && !Array.isArray(raw.tables)) {
            data = raw.tables;
            schemaMap = raw.schema || null;
            views = Array.isArray(raw.views) ? raw.views : null;
        }
        // #536：先整体校验，非数组行集合必须在写入任何目标表之前被拒绝，
        // 否则字符串会被当成可迭代行集合展开成逐字符垃圾行。
        for (const [name, rows] of Object.entries(data)) {
            if (!Array.isArray(rows)) {
                throw createError('ER_PARSE_ERROR', `Invalid rows for table '${name}': expected an array`);
            }
        }
        const summary = {
            tables: 0,
            inserted: 0,
            skipped: 0,
            errors: [],
            rowCounts: {},
            checksums: {},
            triggersRestored: [],
            triggersSkipped: [],
            version: this._getCurrentVersion()
        };
        // audit14 C-05：restore 多表装载需可补偿。快照装载前既有表的行集合与存在性，
        // 中途某张表校验/装载失败时，撤销本次已建表、回滚既有表行集合，避免半成品库。
        const priorTables = {};
        for (const name of Object.keys(this._tables)) {
            const prior = this._tables[name];
            if (prior) priorTables[name] = { rows: (prior._rows || []).map(r => ({ ...r })) };
        }
        const priorHad = new Set(Object.keys(this._tables));
        const restoredNames = [];
        try {
        for (const [name, rows] of Object.entries(data)) {
            // S10-13：目录/混合模式表是懒加载的，meta 已登记但未进内存的表必须先
            // _ensureTable 懒加载复用，否则误判缺失再 _createTableSync 撞 1050 already exists。
            let table = this._ensureTable(name) || this._tables[name];
            if (!table) {
                // 优先按备份里持久化的完整 schema 建表；缺 schema 的旧备份退回按行推断。
                const persisted = schemaMap && schemaMap[name];
                table = this._createTableSync(name, persisted || this._inferWalSchema(rows));
            }
            restoredNames.push(name);
            this._validateImportedRows(table, rows);
            const filtered = this._filterRowsToSchema(table, rows);
            table._loadRows(filtered);
            // D/09：整表替换后必须把表标脏并标记全量重写，否则目录/混合模式
            // _flushDirty 遍历空脏表集合空转，恢复行只在内存、不落盘，重启整表缺失。
            if (typeof table._markAllRowsDirty === 'function') table._markAllRowsDirty();
            if (this._dirMode) {
                this._touchTable(name);
                this._dirtyTables.add(name);
            }
            // #546：整表替换必须写行级 WAL；只有 restore 标记时回放是 no-op，
            // kill -9 后导入行会被旧快照覆盖。
            this._walLogReplaceTable(name);
            // H7-52：整表替换等价于清空 + 批量插入，必须通知插件钩子（此前绕过
            // 全部钩子，xql 等只挂钩子失效的缓存读到替换前的陈旧快照）。
            this._runHooks('afterTruncate', [name]);
            summary.tables++;
            summary.inserted += filtered.length;
            summary.rowCounts[name] = filtered.length;
            summary.checksums[name] = this._checksumRows(filtered);
        }
        } catch (restoreErr) {
            // audit14 C-05：补偿本次已触达的表 —— 新建表撤销，既有表恢复装载前行集合。
            for (const name of restoredNames) {
                const t = this._tables[name];
                if (!t) continue;
                if (!priorHad.has(name)) {
                    try { this._dropTableSync(name); } catch (_) { /* 补偿失败不掩盖原始错误 */ }
                } else if (priorTables[name]) {
                    try { t._loadRows(priorTables[name].rows.map(r => ({ ...r }))); } catch (_) { /* 同上 */ }
                }
            }
            throw restoreErr;
        }
        // 还原 SQL 视图（AST 为纯 JSON；createView API 注册的 queryFn 闭包无法跨进程持久化，跳过）。
        if (Array.isArray(views)) {
            this._restoreSQLViews(views);
        }
        // 还原显式命名索引登记表：先清掉本次恢复表上的旧登记，再按备份重建。
        if (Array.isArray(raw.indexes)) {
            const restoredLower = new Set(Object.keys(data).map(t => String(t).toLowerCase()));
            const map = new Map();
            if (this._indexRegistry) {
                for (const [k, e] of this._indexRegistry) {
                    if (e && restoredLower.has(String(e.table).toLowerCase())) continue;
                    map.set(k, e);
                }
            }
            this._restoreIndexRegistry(raw.indexes);
            for (const [k, e] of map) this._indexRegistry.set(k, e);
        }
        // #540：目标库中备份里没有的表也要清理，恢复结果才是备份的完整快照。
        for (const name of Object.keys(this._tables)) {
            if (name !== '__meta__' && !Object.prototype.hasOwnProperty.call(data, name)) {
                this._dropTableSync(name);
                // H7-52：被移除的表同样要广播 dropTable，摘除插件侧缓存条目。
                this._runHooks('afterDropTable', [name]);
            }
        }
        // D/07：回填迁移版本号到目标库 __meta__（restore 保持同步口径，故走同步建表）。
        if (raw.version !== undefined && raw.version !== null) {
            if (!this._tables['__meta__']) {
                this._createTableSync('__meta__', {
                    key: { type: 'string', primaryKey: true },
                    value: { type: 'any' }
                });
            }
            this._tables['__meta__'].upsert({ key: 'version', value: raw.version });
            summary.version = raw.version;
        }
        // D/06：按备份里的定义重新登记触发器；闭包在同进程内复用存活回调，
        // 跨进程/无存活回调时挂占位回调并在结果里标注 callbackBound:false。
        if (Array.isArray(raw.triggers)) {
            for (const tr of raw.triggers) {
                if (!tr || !tr.name || !tr.event || !tr.table) {
                    summary.triggersSkipped.push({ trigger: tr || null, reason: 'invalid trigger definition' });
                    continue;
                }
                const target = this._tables[tr.table];
                if (!target) {
                    summary.triggersSkipped.push({ name: tr.name, reason: `target table '${tr.table}' not present in backup` });
                    continue;
                }
                const timing = tr.timing || 'before';
                const hookName = tr.hookName || (timing + String(tr.event).charAt(0).toUpperCase() + String(tr.event).slice(1));
                const prev = this._triggers[tr.name];
                if (prev) {
                    const prevTable = this._tables[prev.table];
                    if (prevTable) prevTable.off(prev.hookName, prev.callback);
                }
                const live = _liveTriggerCallbacks.get(_triggerKey(tr.name, tr.event, tr.table));
                const callback = live || (() => {});
                this._triggers[tr.name] = { timing, event: tr.event, table: tr.table, callback, hookName };
                target.on(hookName, callback);
                summary.triggersRestored.push({
                    name: tr.name, timing, event: tr.event, table: tr.table, hookName,
                    callbackBound: Boolean(live)
                });
            }
        }
        this._walWrite({ op: 'restore', from: filePath });
        this._markDirtyLegacy();
        // 目录模式：restore 写入的视图/索引登记在 meta.json，立即落盘而不是等下次 flush。
        if (this._dirMode) {
            try { this._flushDirty(); this._saveMeta(); } catch (_) { /* 与 _saveMeta 失败容忍一致 */ }
        }
        return summary;
    }

    /**
     * D/08：备份完整性自查入口——重读备份文件，逐表比对行数与内容校验和，
     * 返回 { ok, tables, rowCounts, mismatches }；不打开目标库即可核对备份是否齐全。
     */
    verifyBackup(filePath) {
        if (!fs.existsSync(filePath)) {
            throw createError('ER_FILE_NOT_FOUND', filePath);
        }
        const raw = bigintJson.parse(this._readFile(filePath));
        const tables = (raw && raw.tables && typeof raw.tables === 'object' && !Array.isArray(raw.tables))
            ? raw.tables
            : (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {});
        const rowCounts = raw.rowCounts || {};
        const checksums = raw.checksums || {};
        const mismatches = [];
        const actualCounts = {};
        for (const [name, rows] of Object.entries(tables)) {
            if (!Array.isArray(rows)) {
                mismatches.push({ table: name, reason: 'rows not an array' });
                continue;
            }
            actualCounts[name] = rows.length;
            if (rowCounts[name] !== undefined && rowCounts[name] !== rows.length) {
                mismatches.push({ table: name, expectedRows: rowCounts[name], actualRows: rows.length });
            }
            const checksum = this._checksumRows(rows);
            if (checksums[name] !== undefined && checksums[name] !== checksum) {
                mismatches.push({ table: name, reason: 'checksum mismatch' });
            }
        }
        // 反向核对：rowCounts / checksums 里登记、但 tables 集合缺失的幽灵表，
        // 同样属于备份不完整（此前只正向遍历 tables，这类缺表被静默放过、报 ok:true）。
        for (const name of new Set([...Object.keys(rowCounts), ...Object.keys(checksums)])) {
            if (!Object.prototype.hasOwnProperty.call(tables, name)) {
                mismatches.push({ table: name, reason: 'table missing from backup' });
            }
        }
        return { ok: mismatches.length === 0, tables: Object.keys(tables).length, rowCounts: actualCounts, mismatches };
    }

    // ============================================================
    // 持久化
    // ============================================================

    save() {
        // 版本快照
        if (this._versioning) {
            for (const name of Object.keys(this._tables)) {
                this.snapshot(name);
            }
        }

        if (this._memoryMode) return;
        if (this._dirMode) {
            this._flushDirty();
            this._saveMeta();
            this._checkpoint();
            return;
        }

        if (this._jsqlMode) {
            const all = {};
            for (const [name, table] of Object.entries(this._tables)) {
                if (name === '__meta__') continue;
                const pkField = Object.keys(table._schema).find(f => table._schema[f].primaryKey);
                all[name] = { schema: table._persistedSchema(), rows: table._rows, pkField };
            }
            // S10-05a/05b：.jsql 二进制块此前只落表结构/行/主键，SQL 视图定义与命名
            // 索引登记表不落盘，重开后视图丢失、DROP INDEX 按名报不存在。随快照一并写入
            // .jsql 元数据块（与 JSON 快照 __views__ / __indexRegistry__ 同口径）。
            const meta = {
                views: this._serializeSQLViews(),
                indexRegistry: this._serializeIndexRegistry()
            };
            // 与 _writeFile 一致：先确保父目录存在，否则首次立即保存时 openSync 抛 ENOENT。
            const dir = path.dirname(this._filePath);
            if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
            this._jsqlFormat.saveAll(all, meta);
            this._jsqlFormat._close();
            this._dirty = false;
            this._checkpoint();
            return;
        }

        const data = {
            // audit10 G9 #694/#699：独立格式版本与生产方标识，供打开侧做版本护栏；
            // 旧版/旧文件无此字段，读取侧按 legacy 回退解析。
            __format__: {
                kind: 'jsql-neo-json',
                formatVersion: FILE_FORMAT_VERSION,
                producer: PRODUCER_NAME,
                producerVersion: PRODUCER_VERSION
            },
            __schema__: {},
            __meta__: { version: this._getCurrentVersion() }
        };
        for (const [name, table] of Object.entries(this._tables)) {
            if (name === '__meta__') continue;
            data.__schema__[name] = table._persistedSchema();
            data[name] = table.toJSON();
        }
        const persistedViews = this._serializeSQLViews();
        if (persistedViews.length > 0) data.__views__ = persistedViews;
        data.__indexRegistry__ = this._serializeIndexRegistry();

        const json = this._options.pretty
            ? bigintJson.stringify(data, 2)
            : bigintJson.stringify(data);
        this._writeFile(this._filePath, json);
        this._dirty = false;

        // 保存后做检查点
        this._checkpoint();
    }

    _load() {
        try {
        if (this._jsqlMode) {
            this._jsqlFormat._open();
            for (const [name, t] of this._jsqlFormat.tables) {
                if (!this._tables[name]) this._createTableSync(name, t.schema);
                // #547：无主键表没有 pkEntries，rowCount 恒为 0，但行确实写在
                // 数据块里。readTableSync 在无索引时按表 ID 扫描全部数据块，
                // 因此不能再用 rowCount>0 作为是否加载行的门槛。
                const { rows } = this._jsqlFormat.readTableSync(name);
                this._tables[name]._loadRows(rows);
            }
            if (this._jsqlFormat && this._jsqlFormat.formatVersion !== undefined) {
                this._fileFormat = this._jsqlFormat.formatInfo();
            }
            // S10-05a/05b：从 .jsql 元数据块恢复 SQL 视图与命名索引登记表。
            const persistedMeta = this._jsqlFormat.meta;
            if (persistedMeta) {
                if (persistedMeta.views) this._restoreSQLViews(persistedMeta.views);
                if (persistedMeta.indexRegistry) this._restoreIndexRegistry(persistedMeta.indexRegistry);
            }
            // WAL 恢复（此前 .jsql 分支提前 return，导致崩溃后数据全丢）
            this._recoverFromWAL();
            return;
        }

            // P1-10: WAL-only 恢复 —— 主库文件不存在时跳过读取，直接恢复 WAL
            if (!fs.existsSync(this._filePath)) {
                // audit10 G9 #697：快照缺失、仅按 WAL 重建是部分恢复：
                // 只存在于快照中的行无法找回，重建表的类型/约束只能按帧可判定部分保留。
                this._recoveryReport = {
                    source: 'wal-only',
                    partial: true,
                    warnings: ['Snapshot file missing; recovered from WAL only. Rows present only in the snapshot are not available.'],
                    at: Date.now()
                };
                this._recoverFromWAL();
                return;
            }

            const json = this._readFile(this._filePath);
            let data;
            try {
                data = bigintJson.parse(json);
            } catch (parseErr) {
                // #237：快照损坏（崩溃半写）不能直接整库打不开；
                // 记录告警后继续走 WAL 恢复（缺失的表由 WAL 行推断重建）。
                // audit10 G9 #698：除事件/日志外，显式置损坏标记对外可查，
                // 与 .jsql 的 BAD_MAGIC 口径一致，不再静默落成一个空库。
                const warn = new Error(`Snapshot '${this._filePath}' is corrupt (${parseErr.message}); attempting WAL recovery.`);
                warn.code = 'ER_SNAPSHOT_CORRUPT';
                this._metaCorrupt = { kind: 'snapshot-corrupt', error: warn.message, code: warn.code, at: Date.now() };
                this._recoveryReport = {
                    source: 'corrupt-snapshot',
                    partial: true,
                    warnings: [warn.message],
                    at: Date.now()
                };
                try { this._emit('error', warn); } catch (e) { /* 监听器异常不阻塞恢复 */ }
                console.error('[jsql-neo] ' + warn.message);
                this._recoverFromWAL();
                return;
            }

            // audit10 G9 #694/#699：快照格式版本护栏。带 formatVersion 的文件先比对；
            // 高于当前支持版本 → 明确报不兼容，不按当前结构静默解析；无 __format__
            // 字段的旧文件走 legacy 回退解析（兼容 6.8.27 / 6.9.1 写出的快照）。
            const fmt = data && typeof data === 'object' ? data.__format__ : null;
            if (fmt && typeof fmt === 'object') {
                if (typeof fmt.formatVersion === 'number' && fmt.formatVersion > FILE_FORMAT_VERSION) {
                    const verr = new Error(
                        `Snapshot '${this._filePath}' uses unsupported format version ${fmt.formatVersion} ` +
                        `(supported <= ${FILE_FORMAT_VERSION}; producer ${fmt.producer || '?'}@${fmt.producerVersion || '?'}).`
                    );
                    verr.code = 'ER_UNSUPPORTED_FORMAT';
                    this._metaCorrupt = { kind: 'unsupported-format', error: verr.message, code: verr.code, at: Date.now() };
                    this._recoveryReport = { source: 'snapshot', partial: true, warnings: [verr.message], at: Date.now() };
                    try { this._emit('error', verr); } catch (e) { /* 监听器异常不阻塞抛出 */ }
                    throw verr;
                }
                this._fileFormat = {
                    legacy: false,
                    formatVersion: fmt.formatVersion || FILE_FORMAT_VERSION,
                    producer: fmt.producer || PRODUCER_NAME,
                    producerVersion: fmt.producerVersion || null
                };
            } else {
                this._fileFormat = { legacy: true, formatVersion: 0, producer: null, producerVersion: null };
            }

            if (data.__schema__) {
                for (const [name, schema] of Object.entries(data.__schema__)) {
                    if (!this._tables[name]) {
                        this._createTableSync(name, schema);
                    }
                }
            }

            // audit13 C/01：legacy / 加密单文件库的 __meta__ 迁移版本此前在加载时被
            // 跳过，重开后 _getCurrentVersion 读回 0，migrate() 重放全部 up() 撞 1050。
            // 落盘形状为 `{ version: N }`（旧快照可能是行数组），这里回填进记账表。
            if (data.__meta__ !== undefined) {
                if (!this._tables['__meta__']) {
                    this._createTableSync('__meta__', {
                        key: { type: 'string', primaryKey: true },
                        value: { type: 'any' }
                    });
                }
                const meta = data.__meta__;
                if (Array.isArray(meta)) {
                    this._tables['__meta__']._loadRows(meta);
                } else if (meta && typeof meta === 'object' && meta.version != null) {
                    this._tables['__meta__'].upsert({ key: 'version', value: meta.version });
                }
            }

            for (const [name, rows] of Object.entries(data)) {
                if (name !== '__schema__' && name !== '__meta__' && name !== '__format__'
                    && name !== '__views__' && name !== '__indexRegistry__' && this._tables[name]) {
                    this._tables[name]._loadRows(rows);
                }
            }
            if (data.__indexRegistry__) this._restoreIndexRegistry(data.__indexRegistry__);
            if (data.__views__) this._restoreSQLViews(data.__views__);

            // WAL 恢复
            this._recoverFromWAL();
            const walPresent = this._walEnabled && this._walPath && fs.existsSync(this._walPath);
            if (!this._recoveryReport) {
                this._recoveryReport = {
                    source: 'snapshot',
                    walMissing: !walPresent,
                    partial: false,
                    recoveredRows: this._countVisibleRows(),
                    warnings: !walPresent
                        ? ['WAL file not found next to snapshot; if this DB was restored from a backup, verify the .wal was copied alongside.']
                        : [],
                    at: Date.now()
                };
            } else {
                this._recoveryReport.recoveredRows = this._countVisibleRows();
                if (!walPresent && this._recoveryReport.walMissing === undefined) {
                    this._recoveryReport.walMissing = true;
                    this._recoveryReport.warnings.push('WAL file not found next to snapshot; if this DB was restored from a backup, verify the .wal was copied alongside.');
                }
            }
        } catch (e) {
            // S10-03：加密信封缺失密钥等结构化错误不能被包装吞掉 code，原样上抛。
            if (e && (e.code === 'ER_ENCRYPTION_KEY_MISSING' || e.code === 'ER_DECRYPTION_FAILED')) throw e;
            const wrapped = new Error(`Failed to load database from '${this._filePath}': ${e.message}`);
            // 保留内层结构化错误码 / errno / SQLState，避免包装层把裸 OpenSSL 或结构化 code 抹掉。
            if (e && e.code) {
                wrapped.code = e.code;
                wrapped.errno = e.errno;
                wrapped.sqlState = e.sqlState;
                wrapped.cause = e;
            }
            throw wrapped;
        }
    }

    _countVisibleRows() {
        let n = 0;
        for (const table of Object.values(this._tables || {})) {
            if (table && Array.isArray(table._rows)) n += table._rows.length;
        }
        return n;
    }

    _markDirtyLegacy() {
        this._dirty = true;
        if (this._loading) return;
        if (this._options.autoSave && !this._autoSaveTimer) {
            if (this._options.autoSaveInterval > 0) {
                this._autoSaveTimer = setTimeout(() => {
                    this._autoSaveTimer = null;
                    if (this._dirty) this.save();
                }, this._options.autoSaveInterval);
                // #321：legacy 文件模式的自动保存定时器也要 unref()。
                // 同文件的 _flushTimer / _monitorTimer 都已经 unref，唯独这个漏了，
                // 漏调 close() 时进程会被挂到下一次自动保存触发才退出。
                if (this._autoSaveTimer && this._autoSaveTimer.unref) this._autoSaveTimer.unref();
            } else {
                this.save();
            }
        }
    }

    close() {
        if (this._autoSaveTimer) {
            clearTimeout(this._autoSaveTimer);
            this._autoSaveTimer = null;
        }
        // 同样清理内存监控定时器，否则 close() 后仍在后台触发 _checkMemory
        if (this._monitorTimer) { clearInterval(this._monitorTimer); this._monitorTimer = null; }
        if (this._dirMode) {
            try {
                this._flushDirty();
                this._saveMeta();
                // 与 stop() 口径一致：关闭前检查点 WAL，否则残留帧下次打开被整体回放，
                // 无主键表 append-only 帧无幂等去重，重开后行数翻倍。
                this._checkpoint();
                this._closeRowCaches();
            } catch (e) {
                this._emit('error', e);
            }
        } else if (this._dirty && !this._memoryMode) {
            this.save();
        }
        if (this._jsqlFormat) this._jsqlFormat._close();
        this._walCloseFd();
        this._releaseLock();
        // Bug 3: 清理静态信号处理器，防止关闭后还在响应信号
        if (this._sigInstalled) {
            this._sigInstalled = false;
            Database.removeSignalHandler(this);
        }
        // 关闭行缓存持有的文件句柄
        for (const t of Object.values(this._tables)) {
            if (t && typeof t._detachRowCache === 'function') t._detachRowCache();
        }
        this._tables = {};
    }

    /**
     * 目录/混合模式：按 meta 注册表把尚未懒加载的表全部载入内存。
     * 备份/统计等需要覆盖全库的路径必须先调它，否则未触达的表不在 `_tables` 里。
     */
    _ensureAllTablesLoaded() {
        if (!this._dirMode) return;
        for (const name of Object.keys(this._meta.tables || {})) {
            if (!this._tables[name]) this._ensureTable(name);
        }
    }

    /**
     * 已提交视图下某表的行：活动事务内回退到事务开始前快照（深拷贝，不会污染
     * 内存或事务快照），避免把未提交的 INSERT/DELETE 带进备份；事务内新建的表
     * 快照中没有，按空表处理。无活动事务时返回当前行（沿用历史直读口径）。
     */
    _committedViewRows(name, table) {
        const snap = this._transaction ? this._transaction.snapshot : this._txSnapshot;
        if (!snap) return table.toJSON();
        const entry = snap[name];
        if (!entry) return [];
        return bigintJson.parse(bigintJson.stringify(entry.rows));
    }

    /** 迁移器取 schema 用：返回随行持久化的完整 schema（含复合唯一组/二级索引清单）。 */
    getPersistedTableSchema(name) {
        const table = this._ensureTable(name);
        if (table) return table._persistedSchema();
        if (this._dirMode && this._meta.tables[name]) return this._meta.tables[name].schema;
        return null;
    }

    /** 迁移器取行用：已提交视图下的行（不过滤软删除，软删除口径由导出层统一处理）。 */
    getCommittedRows(name) {
        const table = this._ensureTable(name) || this._tables[name];
        if (!table) return [];
        return this._committedViewRows(name, table);
    }

    export(options = {}) {
        // S10-02：目录/混合模式表是懒加载的，先按 meta 注册表预载全部表，
        // 与 backup/stats 同口径，未触达的整表不再被漏掉。
        if (this._dirMode) this._ensureAllTablesLoaded();
        const data = {};
        // S10-12：显式 null 选项归一为空对象，避免解引用 includeSoftDeleted 抛裸 TypeError。
        const opts = options || {};
        // S10-11：与 migrate.exportTableToJSON 同一口径，默认排除软删除行；
        // 需要整库快照（含 _deleted 行）时显式传 includeSoftDeleted: true。
        const includeDeleted = opts.includeSoftDeleted === true;
        for (const [name, table] of Object.entries(this._tables)) {
            if (name === '__meta__') continue;
            let rows = this._committedViewRows(name, table);
            if (!includeDeleted) rows = rows.filter(r => !(r && r._deleted));
            data[name] = rows;
        }
        return data;
    }

    // 导入 / 整表还原与常规插入同一套约束校验：NOT NULL、主键/唯一唯一、类型归一、
    // 取值范围、CHECK 约束；此前两条路径直接 _loadRows，整批绕过全部约束。
    _validateImportedRows(table, rows) {
        // 整表替换语义：约束必须针对「替换后的表状态」校验。表内仍残留替换前旧行时，
        // 备份行与旧行同主键会被误判 1062。这里临时清空行集合再校验；失败则恢复原行，
        // 并原样抛出原始校验错误（不吞错、不降级为 warning）。
        const originalRows = table._rows;
        table._loadRows([]);
        // 替换后的表内容就是这批导入行：唯一性还要在批内自洽，用 tracker 跨行跟踪
        // 主键/唯一列折叠键，避免同一载荷里两条同主键行被双双装载。
        const trackFields = [];
        if (table._primaryKey) trackFields.push(table._primaryKey);
        for (const f of (table._cachedUniqueFields || [])) {
            if (!trackFields.includes(f)) trackFields.push(f);
        }
        const tracker = {};
        for (const f of trackFields) tracker[f] = new Set();
        const cmp = Table.uniqueCompareKey;
        try {
            for (const row of rows) {
                let data = { ...row };
                if (typeof table._applyDefaults === 'function') data = table._applyDefaults(data);
                if (typeof table._applyComputed === 'function') data = table._applyComputed(data);
                if (typeof table._validateDataTypes === 'function') data = table._validateDataTypes(data);
                table._validateConstraints(data, -1, tracker);
                for (const f of trackFields) {
                    const v = data[f];
                    if (v !== undefined && v !== null) tracker[f].add(cmp(v, table._schema[f]));
                }
            }
        } catch (e) {
            table._loadRows(originalRows);
            throw e;
        }
    }

    /**
     * audit17 pr5：导入时目标库缺失的表，按导出行推断 schema 自动建表。
     * 兼容三种载荷：`{table: rows}`、`{table: { schema, rows }}`，以及仅行数组的旧格式。
     */
    _inferSchemaForImport(rows) {
        const schema = {};
        if (!Array.isArray(rows) || rows.length === 0) return schema;
        // 逐行累计字段类型，而不是只取首行样本：首行缺失的字段、首行 null/undefined 的字段，
        // 都应按后续行的非空值定型，避免后续行新出现的列被白名单裁剪掉、或类型失真。
        const fieldType = new Map();
        const fieldVectorDim = new Map();
        const nullOnly = new Set();
        for (const row of rows) {
            if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
            for (const [field, value] of Object.entries(row)) {
                let type = null;
                let vectorDim = null;
                if (typeof value === 'number') type = Number.isInteger(value) ? 'integer' : 'float';
                else if (typeof value === 'bigint') type = 'bigint';
                else if (typeof value === 'boolean') type = 'boolean';
                else if (Array.isArray(value)) type = 'array';
                else if (value !== null && typeof value === 'object') type = 'object';
                else if (typeof value === 'string') {
                    // 规范 JSON 数组字符串（向量列的落库形态）→ 还原 vector + vectorDim，
                    // 避免行式往返把 VECTOR(n) 列降级成普通 string、丢失维度校验。
                    const dim = this._inferVectorDim(value);
                    if (dim != null) { type = 'vector'; vectorDim = dim; }
                }
                // null / undefined 不参与定型；已推断出的类型优先保留。
                if (type !== null) {
                    if (!fieldType.has(field)) {
                        fieldType.set(field, type);
                        if (vectorDim != null) fieldVectorDim.set(field, vectorDim);
                    }
                    nullOnly.delete(field);
                } else if (!fieldType.has(field)) {
                    nullOnly.add(field);
                }
            }
        }
        for (const [field, type] of fieldType) {
            schema[field] = { type };
            if (fieldVectorDim.has(field)) schema[field].vectorDim = fieldVectorDim.get(field);
        }
        // 全程为 null / undefined 的字段沿用 string 兜底，保持既有口径，避免列被白名单裁掉。
        for (const field of nullOnly) schema[field] = { type: 'string' };
        // 常见约定：`id` 且整型唯一 → 还原成 primaryKey + autoIncrement，与 compat/v1 口径一致。
        if (schema.id && schema.id.type === 'integer') {
            const ids = rows.map(r => r && r.id);
            const unique = ids.length > 0 && new Set(ids).size === ids.length && ids.every(v => typeof v === 'number');
            if (unique) {
                schema.id.primaryKey = true;
                schema.id.autoIncrement = true;
            }
        }
        return schema;
    }

    // 识别规范向量串 '[0.1,0.2,0.3]'，返回维度；非向量串返回 null。
    _inferVectorDim(value) {
        const s = String(value).trim();
        if (!s.startsWith('[') || !s.endsWith(']')) return null;
        let arr;
        try { arr = JSON.parse(s); } catch (_) { return null; }
        if (!Array.isArray(arr) || arr.length === 0) return null;
        const ok = arr.every(x => typeof x === 'number' && Number.isFinite(x));
        return ok ? arr.length : null;
    }

    import(data) {
        this._assertWritableTx();
        if (!data || typeof data !== 'object' || Array.isArray(data)) {
            throw createError('ER_PARSE_ERROR', 'Import data must be an object keyed by table name');
        }
        // #536：与 restore 同一口径，非数组行集合在写表前拒绝。
        for (const [name, payload] of Object.entries(data)) {
            let rows = payload;
            if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
                rows = payload.rows;
            }
            if (!Array.isArray(rows)) {
                throw createError('ER_PARSE_ERROR', `Invalid rows for table '${name}': expected an array`);
            }
        }
        for (const [name, payload] of Object.entries(data)) {
            let rows = payload;
            let schema = null;
            if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
                rows = payload.rows;
                schema = payload.schema || null;
            }
            if (!this._tables[name]) {
                const inferred = schema || this._inferSchemaForImport(rows);
                if (Object.keys(inferred).length === 0) continue;
                this._createTableSync(name, inferred);
            }
            const targetTable = this._tables[name];
            // 目标库已演进多出的列：并入载荷 schema，不丢目标侧既有列定义（与 migrate 路径 schema 并集合并对齐）。
            if (schema) {
                for (const [col, def] of Object.entries(schema)) {
                    if (!(col in targetTable._schema)) targetTable._schema[col] = def;
                }
            }
            // 整表替换装载时，按主键保留旧行在载荷未覆盖列上的既有值，避免目标侧既有列被静默裁掉。
            const pk = targetTable._primaryKey;
            const priorByPk = pk ? new Map(targetTable._rows.map(r => [r[pk], r])) : null;
            const mergedRows = rows.map(row => {
                const old = pk && priorByPk.has(row[pk]) ? priorByPk.get(row[pk]) : null;
                return old ? { ...old, ...row } : row;
            });
            this._validateImportedRows(targetTable, mergedRows);
            targetTable._loadRows(this._filterRowsToSchema(targetTable, mergedRows));
            this._walLogReplaceTable(name);
            // H7-52：整表批量装载绕过钩子，插件侧缓存（如 xql）读到陈旧快照；
            // 替换语义等价于清空 + 批量插入，广播 afterTruncate 让缓存失效。
            this._runHooks('afterTruncate', [name]);
        }
        this._walWrite({ op: 'import', tables: Object.keys(data) });
        this._markDirtyLegacy();
    }

    async beginTx(isolationLevel, opts = {}) {
        // #356：与 begin() 的 ER_TRANSACTION_ACTIVE 守卫对齐。活跃事务中再开
        // 事务会覆盖外层 _txSnapshot，使外层写入在回滚后残留。
        if (this.hasActiveTx()) throw createError('ER_TRANSACTION_ACTIVE');
        const supported = ['READ_COMMITTED', 'REPEATABLE_READ'];
        if (isolationLevel && !supported.includes(isolationLevel)) {
            throw createError('ER_NOT_SUPPORTED', `Isolation level '${isolationLevel}' is not supported. Use READ_COMMITTED or REPEATABLE_READ.`);
        }
        // audit16 D-01：与 begin() 共用同一个事务对象与快照 / 回滚逻辑。
        this._beginTxInternal(isolationLevel || this._isolationLevel, opts, 'tx');
        return this._txId;
    }

    async commitTx() {
        // audit9 A9-D#5：无活动事务时 commitTx/rollbackTx 必须与 commit()/rollback()
        // 一样抛 ER_NO_TRANSACTION，不写 txundefined 的 commit/rollback 污染帧。
        if (!this.hasActiveTx()) throw createError('ER_NO_TRANSACTION');
        this.commit();
        if (this._dirMode) {
            try { this._flushDirty(); } catch (e) { this._emit('error', { kind: 'commitFlush', error: e }); }
        } else if (!this._memoryMode) {
            this.save();
        }
    }

    async rollbackTx() {
        if (!this.hasActiveTx()) throw createError('ER_NO_TRANSACTION');
        this.rollback();
        // 修复 B1：rollback 后必须落盘，否则事务期间已 flush 到磁盘的写入
        // 不会被撤销，kill -9 重启后数据不一致（ACID 原子性被破坏）。
        // dirMode 下事务写入已逐表 flush，rollback 后需重新 flush 恢复后的数据；
        // 非 dirMode 下 commitTx 会 save()，rollback 也要 save() 保持一致。
        if (this._dirMode) {
            try { this._flushDirty(); } catch (e) { this._emit('error', e); }
        } else if (!this._memoryMode) {
            this.save();
        }
    }

    // ============================================================
    // 加密（内部）
    // ============================================================

    _writeFile(filePath, content) {
        let payload;
        if (this._encryptKey) {
            const iv = crypto.randomBytes(16);
            const cipher = crypto.createCipheriv('aes-256-cbc', Buffer.from(this._encryptKey.padEnd(32).slice(0, 32)), iv);
            const encrypted = Buffer.concat([cipher.update(content, 'utf8'), cipher.final()]);
            const data = Buffer.concat([iv, encrypted]);
            payload = data.toString('base64');
        } else {
            payload = content;
        }
        // #237：先写临时文件 + fsync，再原子 rename；崩溃只会留下旧快照或新快照，
        // 不会出现写到一半的半份 JSON。
        const dir = path.dirname(filePath);
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        const tmp = filePath + '.tmp';
        const fd = fs.openSync(tmp, 'w', 0o600);
        try {
            fs.writeFileSync(fd, payload, 'utf8');
            fs.fsyncSync(fd);
        } finally {
            fs.closeSync(fd);
        }
        fs.renameSync(tmp, filePath);
    }

    _readFile(filePath) {
        if (this._encryptKey) {
            const data = Buffer.from(fs.readFileSync(filePath, 'utf8'), 'base64');
            const iv = data.slice(0, 16);
            const encrypted = data.slice(16);
            try {
                const decipher = crypto.createDecipheriv('aes-256-cbc', Buffer.from(this._encryptKey.padEnd(32).slice(0, 32)), iv);
                return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8');
            } catch (e) {
                // 错密钥 / 密文被篡改时 Node/OpenSSL 直接抛原生 bad-decrypt 错误；
                // 归一为结构化错误码（与目录模式 JSQL_BAD_KEY 口径一致），不再漏出裸错误。
                const err = new Error(
                    `Failed to decrypt '${filePath}' (wrong encryptKey or tampered data): ${e.message}`
                );
                err.code = 'ER_DECRYPTION_FAILED';
                err.errno = 1226;
                err.sqlState = 'HY000';
                err.cause = e;
                throw err;
            }
        }
        const raw = fs.readFileSync(filePath, 'utf8');
        // S10-03/07/08：无密钥打开加密库 / 校验或恢复加密备份时，legacy 密文是
        // base64(iv+ciphertext)，首字符既不是 `{` 也不是 `[`。此前密文被当损坏明文
        // JSON 抛裸 SyntaxError（或静默落成空库）。这里识别加密信封并抛结构化错误。
        if (this._looksEncrypted(raw)) {
            const err = new Error(
                `File '${filePath}' is encrypted but no encryptKey was provided`
            );
            err.code = 'ER_ENCRYPTION_KEY_MISSING';
            err.errno = 1227;
            err.sqlState = 'HY000';
            throw err;
        }
        return raw;
    }

    /** legacy 单文件 / 备份密文识别：非 JSON 对象/数组开头、且为可解码 base64 信封即视为加密。 */
    _looksEncrypted(raw) {
        if (raw == null) return false;
        const t = String(raw).trim();
        if (!t) return false;
        const c = t[0];
        if (c === '{' || c === '[') return false;
        // 加密信封是 base64(iv+ciphertext)；纯随机二进制 / 半写损坏字节不在 base64 字符集内，
        // 不能误判成缺密钥加密库，仍走原有损坏快照兜底路径。
        if (!/^[A-Za-z0-9+/=\s]+$/.test(t)) return false;
        try {
            return Buffer.from(t, 'base64').length >= 16;
        } catch {
            return false;
        }
    }
}

module.exports = Database;
module.exports.parseFieldShorthand = parseFieldShorthand;