// © Vexify 2026 All Rights Reserved.
/**
 * 跨引擎对象 API 补齐。
 *
 * wasm / native 客户端此前只挂了 CRUD 子集，纯 JS Database 上的
 * update / removeWhere / truncate / renameTable / stats / 保存点族 在两类
 * 客户端上缺失，照文档示例调用会抛 `not a function`。这里把能建立在
 * 两类客户端共有原语（find / updateById / removeByIds / createTable /
 * insertMany / dropTable / count / 表登记）之上的方法统一补齐；保存点族
 * 因引擎侧没有行级快照能力，显式抛不支持错误，不静默假装成功。
 */

function unsupportedSavepoint(op) {
  const e = new Error(
    `${op} is not supported by this engine: it has no savepoint support. ` +
    `The built-in Database engine (require('jsql-neo').Database) supports it; ` +
    `the wasm/native engines do not yet. Use ROLLBACK to abort the whole transaction instead.`
  );
  e.code = 'ER_NOT_SUPPORTED';
  return e;
}

function unsupported(op, reason) {
  const e = new Error(
    `${op} is not supported by this engine: ${reason}. ` +
    `The built-in Database engine (require('jsql-neo').Database) supports it; ` +
    `the wasm/native engines do not yet.`
  );
  e.code = 'ER_NOT_SUPPORTED';
  return e;
}

const { rankVectorRows } = require('./vector');

function applyObjectApi(proto) {
  /**
   * update(table, filter, updates)：命中行逐行 updateById，返回更新行数。
   * 对齐 Database.update(tableName, query, updates) 的返回口径。
   */
  proto.update = async function update(table, filter, updates) {
    const rows = await this.find(table, filter || {}, { limit: 1e9, offset: 0 });
    const pkCols = typeof this._pkCols === 'function' ? this._pkCols(table) : [this._pkOf(table)].filter(Boolean);
    const pk = pkCols[0] || null;
    let count = 0;
    for (const row of rows) {
      // A23-S12-04 / A23-S12-05：无主键表按行对象定位；复合主键按整行元组定位。
      const id = pkCols.length >= 2 ? row : (pk ? row[pk] : row);
      const res = await this.updateById(table, id, updates || {});
      if (!res || res.ok !== false) count++;
    }
    return count;
  };

  /**
   * removeWhere(table, filter)：命中行逐行删除，返回 { ok, count }。
   * 对齐 Database.removeWhere 的返回口径。
   */
  proto.removeWhere = async function removeWhere(table, filter) {
    const rows = await this.find(table, filter || {}, { limit: 1e9, offset: 0 });
    const pkCols = typeof this._pkCols === 'function' ? this._pkCols(table) : [this._pkOf(table)].filter(Boolean);
    const pk = pkCols[0] || null;
    // A23-S12-04 / A23-S12-05：无主键 / 复合主键表传行对象，由绑定层按行内容定位序列号。
    const ids = rows
      .map(r => pkCols.length >= 2 ? r : (pk ? r[pk] : r))
      .filter(id => id !== undefined && id !== null);
    if (ids.length) await this.removeByIds(table, ids);
    return { ok: true, count: ids.length };
  };

  /**
   * remove(table, filter, options)：按条件硬删除，NeDB 语义；与 removeWhere 同口径
   * 只匹配可见行。`options.multi` 缺省 false 只删首条，true 删全部匹配。
   * 对齐 Database.remove 的返回口径 `{ ok, count }`。
   */
  proto.remove = async function remove(table, filter, options = {}) {
    const rows = await this.find(table, filter || {}, { limit: 1e9, offset: 0 });
    const multi = !!(options && options.multi === true);
    const targets = multi ? rows : rows.slice(0, 1);
    const pk = this._pkOf(table);
    const ids = targets
      .map(r => (pk ? r[pk] : r.id))
      .filter(id => id !== undefined && id !== null);
    if (ids.length) await this.removeByIds(table, ids);
    return { ok: true, count: ids.length };
  };

  /**
   * softDelete(table, filter, options)：核心引擎没有软删除（`_deleted` 标记）能力，
   * 与保存点族一致显式抛 ER_NOT_SUPPORTED，不静默假装成功。纯 JS Database 引擎支持。
   */
  proto.softDelete = function softDelete() {
    throw unsupported('SOFT DELETE', 'the core engine has no soft-delete (`_deleted`) marker');
  };

  /** restore(table, filter)：同上，软删除恢复在核心引擎不可用。 */
  proto.restore = function restore() {
    throw unsupported('RESTORE', 'the core engine has no soft-delete (`_deleted`) marker');
  };

  /** truncate(table)：清空整表，返回删除行数，对齐 Database.truncate 的返回口径。 */
  proto.truncate = async function truncate(table) {
    const rows = await this.find(table, {}, { limit: 1e9, offset: 0 });
    const count = rows.length;
    if (count === 0) return 0;
    // A23-S12-02：核心未暴露独立的自增序号重置绑定；按同 schema 重建空表达到
    // TRUNCATE 语义（核心新表 next_id 从 1 起），与纯 JS 引擎清空后计数器归零对齐。
    const schema = await this.getTableSchema(table);
    await this.dropTable(table);
    await this.createTable(table, schema || {});
    return count;
  };

  /**
   * renameTable(old, new)：两类引擎都没有改名绑定，按
   * 「同 schema 建新表 → 复制行 → 删旧表」对齐 Database.renameTable 语义。
   */
  proto.renameTable = async function renameTable(oldName, newName) {
    if (oldName === newName) return this.hasTable(oldName);
    if (!this.hasTable(oldName)) throw new Error(`ER_NO_SUCH_TABLE: ${oldName}`);
    if (this.hasTable(newName)) throw new Error(`ER_TABLE_EXISTS_ERROR: ${newName}`);
    // 注意：wasm 端 getTableSchema 是 async，必须 await 拿到 schema 对象。
    const schema = await this.getTableSchema(oldName);
    const rows = await this.find(oldName, {}, { limit: 1e9, offset: 0 });
    await this.createTable(newName, schema);
    if (rows.length) await this.insertMany(newName, rows);
    await this.dropTable(oldName);
    return true;
  };

  /**
   * stats()：表级概览。两类客户端的 count 是异步的，故 stats 返回 Promise，
   * 与 Database.stats() 的同步对象口径不同（引擎约束使然）。
   */
  proto.stats = async function stats() {
    const tables = this.getTables() || [];
    const tableStats = {};
    let totalRows = 0;
    for (const name of tables) {
      let rowCount = 0;
      try { rowCount = await this.count(name); } catch (_) { rowCount = 0; }
      totalRows += rowCount;
      const schema = (await this.getTableSchema(name)) || {};
      tableStats[name] = {
        rowCount,
        columns: Object.keys(schema).length,
        primaryKey: this._pkOf(name),
      };
    }
    return {
      tables: tables.length,
      totalRows,
      tableStats,
      engine: (this.constructor && this.constructor.name) || 'unknown',
    };
  };

  /**
   * vectorSearch(table, column, query, {k, metric, filter}) — v6.12.0.
   * Ranks rows by distance to a query vector (cosine by default).
   */
  proto.vectorSearch = async function vectorSearch(table, column, query, options = {}) {
    const { k = 10, metric = 'cosine', filter = null } = options || {};
    const schema = (this._schemas && this._schemas[table]) || {};
    const def = schema[column];
    if (!def) {
      const err = new Error(`Unknown column '${column}' in '${table}'`);
      err.code = 'ER_BAD_FIELD_ERROR';
      throw err;
    }
    if (String(def.type || '').toLowerCase() !== 'vector') {
      const err = new Error(`Column '${column}' in '${table}' is not a VECTOR column`);
      err.code = 'ER_VECTOR_INVALID';
      throw err;
    }
    const rows = await this.find(table, filter || {}, { limit: 1e9, offset: 0 });
    return rankVectorRows(rows, column, query, { k, metric, dim: def.vectorDim });
  };

  // 保存点族：Rust 侧事务没有暴露行级快照，无法真正回滚到保存点。
  // listSavepoints 对齐 Database 无事务时返回空数组；其余三个显式抛错。
  proto.listSavepoints = function listSavepoints() { return []; };

  // S12-14：与纯 JS Database 对称的事务状态自省方法。绑定层事务状态由
  // this._txId 镜像维护，这里据此给出活动标记与状态快照。
  proto.hasActiveTx = function hasActiveTx() { return this._txId !== undefined; };
  proto.inTransaction = function inTransaction() { return this.hasActiveTx(); };
  proto.getTransactionState = function getTransactionState() {
    return {
      active: this.hasActiveTx(),
      readOnly: false,
      failed: false,
      isolation: null,
      lastError: null,
      savepoints: typeof this.listSavepoints === 'function' ? this.listSavepoints() : [],
    };
  };
  proto.savepoint = function savepoint(name) { throw unsupportedSavepoint(`SAVEPOINT '${name}'`); };
  proto.rollbackTo = function rollbackTo(name) { throw unsupportedSavepoint(`ROLLBACK TO SAVEPOINT '${name}'`); };
  proto.releaseSavepoint = function releaseSavepoint(name) { throw unsupportedSavepoint(`RELEASE SAVEPOINT '${name}'`); };
}

module.exports = { applyObjectApi };
