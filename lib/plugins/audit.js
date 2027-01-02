/**
 * audit —— 记录数据变更审计日志（内存环形缓冲）。
 *
 * @example
 * db.use(require('jsql-neo/lib/plugins').audit({ limit: 500 }));
 * db.plugin('audit').entries();   // [{ at, op, table, count }]
 */
const { definePlugin } = require('../plugin');

function createAudit(opts = {}) {
  const limit = opts.limit || 1000;
  const entries = [];

  const push = e => {
    entries.push({ at: Date.now(), ...e });
    if (entries.length > limit) entries.splice(0, entries.length - limit);
  };
  const rowCount = rows => (Array.isArray(rows) ? rows.length : 1);
  // A22-S11-10：update/delete 钩子的变更行数位置不固定——
  // 有的路径是第 4 参（update(table, query, updates, count)），
  // 有的是第 3 参（delete(table, query, count)），有的包在结果对象 { count } 里。
  // 扫描钩子参数，取第一个 number 或对象上的 count 字段。
  const extractCount = args => {
    for (const arg of args.slice(1)) {
      if (typeof arg === 'number') return arg;
      if (arg && typeof arg === 'object' && !Array.isArray(arg) && typeof arg.count === 'number') {
        return arg.count;
      }
      if (Array.isArray(arg)) return arg.length;
    }
    return undefined;
  };

  return definePlugin('audit', {
    config: { limit },
    api: {
      entries: () => entries.map(e => ({ ...e })),
      size: () => entries.length,
      clear: () => { entries.length = 0; }
    },
    hooks: {
      afterInsert(table, rows) { push({ op: 'insert', table, count: rowCount(rows) }); },
      afterUpdate(table, ...rest) { push({ op: 'update', table, count: extractCount(rest) }); },
      afterDelete(table, ...rest) { push({ op: 'delete', table, count: extractCount(rest) }); },
      afterCreateTable(name) { push({ op: 'createTable', table: name }); },
      afterDropTable(name) { push({ op: 'dropTable', table: name }); }
    }
  });
}

module.exports = { createAudit, audit: createAudit };