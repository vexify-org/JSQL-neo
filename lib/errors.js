// © Vexify 2026 All Rights Reserved.
/**
 * JSQL Error Codes — MySQL 风格错误码体系
 */

// 部分错误码对应的标准 SQLSTATE（其余沿用协议层兜底 HY000）。
const SQLSTATE_BY_CODE = {
    1052: '23000',
};

class JSQL_Error extends Error {
    constructor(code, message, details = {}) {
        super(message);
        this.name = 'JSQL_Error';
        this.code = code;
        // 与 MySQL 协议层对齐：数字错误码同时挂到 errno，便于客户端按码分类。
        this.errno = typeof code === 'number' ? code : undefined;
        this.details = details;
        this.timestamp = new Date().toISOString();
        // MySQL 风格兼容字段：errno 与 code 同口径（数值）；非数值/未知码归入
        // 通用 1105。sqlState 仅在显式给出时挂载，缺省留空，交由 wire 层按
        // errno 映射（避免默认 HY000 覆盖 1054→42S22 这类标准映射）。
        this.errno = typeof code === 'number' ? code
            : (Number(details.errno) || 1105);
        this.sqlState = details.sqlState || SQLSTATE_BY_CODE[this.errno] || undefined;
    }

    toJSON() {
        return {
            error: true,
            name: this.name,
            code: this.code,
            errno: this.errno,
            sqlState: this.sqlState,
            message: this.message,
            details: this.details,
            timestamp: this.timestamp
        };
    }
}

// MySQL 兼容错误码
const ErrorCodes = {
    // 表/库操作
    ER_TABLE_EXISTS:          { code: 1050,  msg: "Table '%s' already exists" },
    ER_NO_SUCH_TABLE:         { code: 1146,  msg: "Table '%s' doesn't exist" },
    ER_DB_CREATE_EXISTS:      { code: 1007,  msg: "Can't create database '%s'; database exists" },
    ER_BAD_DB_ERROR:         { code: 1049,  msg: "Unknown database '%s'" },
    ER_NONEXISTING_GRANT:    { code: 1141,  msg: "There is no such grant defined for user '%s'" },

    // 列操作
    ER_DUP_FIELDNAME:         { code: 1060,  msg: "Duplicate column name '%s'" },
    ER_BAD_FIELD_ERROR:       { code: 1054,  msg: "Unknown column '%s' in '%s'" },
    // MySQL 1052 ER_NONUNIQ_ERROR：裸列名在多张表间归属不唯一（歧义列）
    ER_NONUNIQ_ERROR:         { code: 1052,  msg: "Column '%s' in '%s' is ambiguous" },
    ER_CANT_DROP_FIELD:       { code: 1091,  msg: "Can't DROP '%s'; check that column exists" },
    ER_KEY_COLUMN_DOES_NOT_EXIST: { code: 1072, msg: "Key column '%s' doesn't exist in table" },

    // 约束
    ER_DUP_ENTRY:             { code: 1062,  msg: "Duplicate entry '%s' for key '%s'" },
    ER_DUP_KEYNAME:           { code: 1061,  msg: "Duplicate key name '%s'" },
    ER_MULTIPLE_PRI_KEY:      { code: 1068,  msg: "Multiple primary key defined" },
    ER_INVALID_DEFAULT:        { code: 1067,  msg: "Invalid default value for '%s'" },
    ER_WRONG_FIELD_WITH_GROUP:{ code: 1075,  msg: "Incorrect table definition; there can be only one AUTO_INCREMENT column" },
    ER_NO_DEFAULT_FOR_FIELD:  { code: 1364,  msg: "Field '%s' doesn't have a default value" },
    ER_BAD_NULL_ERROR:        { code: 1048,  msg: "Column '%s' cannot be null" },
    ER_CHECK_CONSTRAINT:      { code: 3819,  msg: "Check constraint '%s' is violated" },
    // audit12 C/04：现行 MySQL 口径 1452 ER_NO_REFERENCED_ROW_2 / 1451 ER_ROW_IS_REFERENCED_2（1216/1217 为 4.x 旧码）
    ER_NO_REFERENCED_ROW:     { code: 1452,  msg: "Cannot add or update: foreign key constraint fails" },
    ER_ROW_IS_REFERENCED:     { code: 1451,  msg: "Cannot delete or update: a foreign key constraint fails" },
    ER_NO_REFERENCED_ROW_2:   { code: 1452,  msg: "Cannot add or update a child row: a foreign key constraint fails (%s)" },

    // 数据类型
    ER_TRUNCATED_WRONG_VALUE: { code: 1292,  msg: "Truncated incorrect %s value: '%s'" },
    // MySQL 1265：严格模式下 ENUM/SET 成员越界拒绝（非严格模式置空串并告警）
    ER_WARN_DATA_TRUNCATED:   { code: 1265,  msg: "Data truncated for column '%s'" },
    // 聚合函数出现在 WHERE 中（MySQL 1111: Invalid use of group function）
    ER_INVALID_GROUP_FUNC_USE:{ code: 1111,  msg: "Invalid use of group function: aggregate functions are not allowed in WHERE ('%s')" },
    ER_INVALID_DATE:          { code: 1292,  msg: "Incorrect date value: '%s' in column '%s'" },
    ER_DATA_TOO_LONG:         { code: 1406,  msg: "Data too long for column '%s'" },
    ER_OUT_OF_RANGE:          { code: 1264,  msg: "Out of range value for column '%s'" },

    // 事务
    ER_TRANSACTION_ACTIVE:    { code: 1568,  msg: "Transaction already in progress" },
    ER_NO_TRANSACTION:        { code: 1569,  msg: "No transaction in progress" },
    // audit13 F/02：READ ONLY 事务内执行写语句（MySQL 1792 ER_CANT_EXECUTE_IN_READ_ONLY_TRANSACTION）
    ER_TRANSACTION_READ_ONLY: { code: 1792,  msg: "Cannot execute statement in a READ ONLY transaction" },
    // 保存点不存在（MySQL 用这个码：SAVEPOINT xxx does not exist）
    ER_SP_DOES_NOT_EXIST:     { code: 1305,  msg: "SAVEPOINT %s does not exist" },
    ER_FUNCTION_NOT_EXIST:    { code: 1305,  msg: "FUNCTION %s does not exist" },
    ER_SUBSELECT_NO_1_ROW:    { code: 1242,  msg: "Subquery returns more than 1 row" },
    // 标量子查询（单值上下文）返回多列（MySQL 1241）
    ER_OPERAND_COLUMNS:       { code: 1241,  msg: "Operand should contain 1 column(s)" },
    ER_WRONG_VALUE_COUNT_ON_ROW: { code: 1136, msg: "Column count doesn't match value count at row %s" },
    ER_TRUNCATE_ILLEGAL_FK:   { code: 1701,  msg: "Cannot truncate a table referenced in a foreign key constraint (%s)" },
    ER_ROW_IS_REFERENCED_2:   { code: 1451,  msg: "Cannot delete or update a parent row: a foreign key constraint fails (%s)" },
    // audit16 pr01：DDL 阶段外键引用表不存在（MySQL 1215 ER_FOREIGN_KEY_NO_TABLE）
    ER_FOREIGN_KEY_NO_TABLE:  { code: 1215,  msg: "Cannot add foreign key constraint: referenced table '%s' does not exist" },
    // MySQL 1369：可更新视图 WITH CHECK OPTION 写回的行不再满足视图谓词
    ER_VIEW_CHECK_FAILED:      { code: 1369,  msg: "Check option failed for view '%s'" },

    // 其他
    ER_NOT_SUPPORTED:         { code: 1235,  msg: "This version doesn't yet support '%s'" },
    ER_PARSE_ERROR:           { code: 1064,  msg: "You have an error in your syntax: %s" },
    // 未开启多语句时拦截堆叠语句：标准 MySQL 归 ER_MULTI_STATEMENTS_DISABLED(1172)，
    // 不再误用语法错 1064 / 42000。
    ER_MULTI_STATEMENTS_DISABLED: { code: 1172, msg: "Multi-statement execution is not enabled: too many statements (%s > %s)" },
    ER_LOCK_WAIT_TIMEOUT:     { code: 1205,  msg: "Lock wait timeout exceeded; try restarting transaction" },
    ER_FILE_NOT_FOUND:        { code: 1017,  msg: "Can't find file: '%s'" },
    ER_VIEW_EXISTS:           { code: 1050,  msg: "View '%s' already exists" },
    ER_TRIGGER_EXISTS:        { code: 1359,  msg: "Trigger '%s' already exists" },
    ER_TRIGGER_NOT_FOUND:     { code: 1360,  msg: "Trigger '%s' does not exist" },
    // MySQL 1395：视图含 DISTINCT / 聚合 / 分组 / 多表连接等，不可更新
    ER_NON_UPDATABLE_VIEW:    { code: 1395,  msg: "View '%s' is not updatable" },
    ER_PLUGIN_ERR:            { code: 1125,  msg: "Plugin error: %s" },
    ER_PLUGIN_ABORT:          { code: 1125,  msg: "Operation aborted by plugin: %s" },
    ER_TABLE_EXISTS_ERROR:    { code: 1050,  msg: "Table '%s' already exists" },
    ER_BAD_TABLE_NAME:        { code: 1058,  msg: "Invalid table name '%s'" },
    ER_BAD_REGEX:             { code: 1258,  msg: "Unsafe regular expression rejected: %s" },
    ER_DBATTACH_EXISTS:       { code: 1007,  msg: "Database '%s' already attached" },
    ER_DBATTACH_NOT_FOUND:    { code: 1049,  msg: "Attached database '%s' not found" },
    ER_INVALID_JSON_PATH:     { code: 3143,  msg: "Invalid JSON path expression: '%s'" },
    ER_INVALID_PATH:          { code: 1102,  msg: "Invalid file path: '%s'" },
};

/**
 * 创建错误
 */
function createError(codeKey, ...args) {
    const template = ErrorCodes[codeKey];
    if (!template) {
        // 未知码不归落成字符串 'UNKNOWN'（与已知码数值 code 口径不一致），
        // 统一归入通用错误码 1105 / HY000，原始 key 保留在 details.codeKey。
        return new JSQL_Error(1105, `Unknown error: ${codeKey}`,
            { codeKey, args, errno: 1105, sqlState: 'HY000' });
    }

    // 单次扫描替换：占位符按模板顺序消费，参数内容原样写入。
    //
    // 旧实现是 `for (args) msg = msg.replace('%s', () => String(arg))`，
    // 每一轮都在**上一轮的结果**上再找第一个 '%s' —— 参数里自带的 '%s'
    // 会被当成下一个占位符吃掉，且顺序错位：
    //   createError('ER_BAD_FIELD_ERROR', 'X%sY', 'Z')
    //     → "Unknown column 'XZY' in '%s'"（X%sY 被改写成 XZY）
    // 正确结果是 "Unknown column 'X%sY' in 'Z'"。
    let i = 0;
    // 实参不足时缺失位置回退 '?'，不能把字面 '%s' 展示给用户。
    let msg = template.msg.replace(/%s/g, () => (i < args.length ? String(args[i++]) : '?'));
    if (args.length > 0 && !/%s/.test(template.msg)) {
        // 模板里没有占位符（如 ER_NO_TRANSACTION）时，参数不能被静默丢弃：
        // 追加在后面，至少保留调用方给出的上下文。
        const rest = args.map(a => String(a)).join(' ');
        msg = rest ? `${msg} (${rest})` : msg;
    }

    return new JSQL_Error(template.code, msg, { args });
}

module.exports = { JSQL_Error, ErrorCodes, createError };