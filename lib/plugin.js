/**
 * JSQL-NEO 可编程插件系统
 *
 * 统一的插件运行时，被 native / wasm / js 三个引擎共用，开放四类扩展点：
 *   1. 生命周期钩子（HOOKS）——在引擎操作前后触发，返回 false 可中止操作；
 *   2. 事件监听（onEvent / emit）——操作完成后广播；
 *   3. 上下文接口（ctx）——插件拿到引擎能力、schema、日志、配置与私有存储；
 *   4. 插件 API（api / db.plugin(name)）——插件对外暴露可编程接口。
 *
 * 约定：钩子内不要调用会再次触发钩子的引擎方法（native 引擎会抛
 * ER_PLUGIN_REENTRY 保护 N-API 不崩溃）；需要修改数据时直接原地修改传入的
 * 数组 / 对象，返回 undefined；返回 false 表示中止本次操作。
 */

/** 内置生命周期钩子名（自定义钩子名也会被自动登记，无需在此声明） */
const HOOKS = Object.freeze([
  'beforeInsert', 'afterInsert',
  'beforeUpdate', 'afterUpdate',
  'beforeDelete', 'afterDelete',
  'beforeFind', 'afterFind',
  'beforeCreateTable', 'afterCreateTable',
  'beforeDropTable', 'afterDropTable',
  // #531：整表变更事件——truncate / renameTable，供 xql 缓存等插件失效。
  'beforeTruncate', 'afterTruncate',
  'beforeRenameTable', 'afterRenameTable',
  'beforeFlush', 'afterFlush',
  'beforeCount', 'afterCount',
  'beforeQuery', 'afterQuery',
  'onStart', 'onStop'
]);

/** 创建一个预置了全部内置钩子的空注册表 */
function createHookRegistry() {
  const reg = {};
  for (const h of HOOKS) reg[h] = [];
  return reg;
}

class Plugin {
  /**
   * @param {string} name 插件名（用于 db.plugin(name) 取 API、私有存储隔离）
   * @param {object} [opts]
   * @param {string} [opts.version]
   * @param {object} [opts.hooks] { hookName: fn | fn[] }
   * @param {string[]} [opts.depends] 依赖的其它插件名
   * @param {number} [opts.priority]
   * @param {object} [opts.config] 传给插件的配置
   * @param {object} [opts.api] 插件对外暴露的接口对象
   * @param {function} [opts.onEvent]
   * @param {function} [opts.install] install(engine, ctx)
   */
  constructor(name, opts = {}) {
    this.name = name;
    this.version = opts.version || null;
    this.hooks = opts.hooks || {};
    this.depends = opts.depends || [];
    this.priority = opts.priority || 0;
    this.config = opts.config || {};
    this.api = opts.api || null;
    this._onEvent = opts.onEvent || null;
    this._install = opts.install || null;
  }

  onEvent(fn) {
    this._onEvent = fn;
    return this;
  }

  /** 注册钩子；同名钩子可多次注册，按注册顺序执行 */
  on(hook, fn) {
    if (!this.hooks[hook]) this.hooks[hook] = [];
    if (!Array.isArray(this.hooks[hook])) this.hooks[hook] = [this.hooks[hook]];
    this.hooks[hook].push(fn);
    return this;
  }

  install(fn) {
    this._install = fn;
    return this;
  }

  /** 声明插件对外暴露的接口 */
  expose(api) {
    this.api = api;
    return this;
  }

  build() {
    const inst = {
      name: this.name,
      version: this.version,
      hooks: this.hooks,
      depends: this.depends,
      priority: this.priority,
      config: this.config
    };
    if (this.api) inst.api = this.api;
    if (this._onEvent) inst.onEvent = this._onEvent;
    if (this._install) inst.install = this._install;
    return inst;
  }
}

/** 以函数式风格定义插件：definePlugin('name', { hooks, api, install }) */
function definePlugin(name, def = {}) {
  return new Plugin(name, def).build();
}

/** 登记单个钩子；未知钩子名会自动创建，便于插件自定义扩展点。
 *  同时记录登记方的 priority，供 runHooks 按 priority 排序（#84）。
 *  A22-S11-05：钩子值不是函数时必须明确报错，不能静默跳过——否则插件
 *  仍出现在引擎清单上，调用方误以为钩子已生效。 */
function registerHook(engine, hook, fn, priority = 0) {
  if (typeof fn !== 'function') {
    throw new Error(`registerHook: hook '${hook}' must be a function, got ${typeof fn}`);
  }
  if (!engine._hooks) engine._hooks = createHookRegistry();
  if (!engine._hooks[hook]) engine._hooks[hook] = [];
  engine._hooks[hook].push({ fn, priority: priority || 0 });
  return engine;
}

/** 把一个插件声明的所有钩子登记到引擎上 */
function registerHooks(engine, plugin) {
  if (!plugin || !plugin.hooks) return engine;
  for (const [hook, val] of Object.entries(plugin.hooks)) {
    const fns = Array.isArray(val) ? val : [val];
    for (const fn of fns) registerHook(engine, hook, fn, plugin.priority || 0);
  }
  return engine;
}

/** 引擎 → 插件 API 注册表 */
function getPluginApis(engine) {
  if (!engine._pluginApis) engine._pluginApis = new Map();
  return engine._pluginApis;
}

/** 引擎 → 插件私有存储（按插件名隔离） */
function getPluginStore(engine, name) {
  if (!engine._pluginStores) engine._pluginStores = new Map();
  if (!engine._pluginStores.has(name)) engine._pluginStores.set(name, new Map());
  return engine._pluginStores.get(name);
}

/**
 * 构建插件上下文。优先走引擎自身的公开方法，缺失时回退到约定的内部字段，
 * 使三个引擎共享同一套插件 API。
 */
function buildPluginContext(engine, plugin) {
  const name = plugin.name || 'anonymous';
  const version = plugin.version || null;
  const store = getPluginStore(engine, name);
  const ctx = {
    name,
    version,
    engine,
    plugin,
    config: plugin.config || {},
    store,
    /** 注册生命周期钩子 / 自定义钩子 */
    on(hook, fn) { return engine.on(hook, fn); },
    /** 注册事件监听 */
    onEvent(fn) { return engine.onEvent(fn); },
    /** 广播事件 */
    emit(eventName, data) { return engine.emit(eventName, data); },
    /** 主动触发一个钩子（含自定义钩子） */
    hook(hookName, ...args) { return engine.runHook(hookName, ...args); },
    /** 组合：加载另一个插件 */
    use(other, opts) { return engine.use(other, opts); },
    /** 表清单（同步） */
    tables() {
      if (engine._tableNames) return Array.from(engine._tableNames);
      if (typeof engine.getTables === 'function') return engine.getTables();
      return [];
    },
    /** 表实例（Pure JS 引擎）；不存在或非该引擎时返回 null (#500) */
    table(t) {
      if (engine._tables && engine._tables[t]) return engine._tables[t];
      return null;
    },
    /** 表是否存在 */
    hasTable(t) {
      if (typeof engine.hasTable === 'function') return engine.hasTable(t);
      return !!(engine._tableNames && engine._tableNames.has(t));
    },
    /** 表 schema（同步，可能为 null） */
    getTableSchema(t) {
      if (engine._schemas && engine._schemas[t] !== undefined) return engine._schemas[t];
      if (typeof engine.getTableSchema === 'function') return engine.getTableSchema(t);
      return null;
    },
    /** 带插件名前缀的日志 */
    log(...args) { console.log(`[jsql:${name}]`, ...args); },
    /** 运行期声明插件 API */
    expose(api) {
      plugin.api = api;
      getPluginApis(engine).set(name, api);
      return api;
    }
  };
  return ctx;
}

/**
 * 把一个插件应用到引擎：登记钩子、调用 install、挂载事件与 API。
 * 引擎的 `use()` 只需 `return applyPlugin(this, plugin, opts)`。
 * @returns {object} engine（便于链式调用）
 */
function applyPlugin(engine, plugin, opts) {
  // 字符串 → 内置插件名（懒加载，避免与 plugins/index 形成加载期循环依赖）
  if (typeof plugin === 'string') {
    plugin = require('./plugins').resolve(plugin, opts);
  }
  if (typeof plugin === 'function') plugin = { install: plugin };
  if (!plugin || typeof plugin !== 'object') {
    throw new Error('use: plugin must be an object, a function, or a builtin plugin name');
  }
  if (!engine._plugins) engine._plugins = [];
  if (!engine._eventListeners) engine._eventListeners = [];
  if (!engine._pendingPlugins) engine._pendingPlugins = new Set();
  if (!engine._pluginEngineProps) engine._pluginEngineProps = new Map();

  // P3-2 / #487: 重复 use() 同一插件钩子双触发——具名插件按 name 去重；
  // 无名插件按对象引用去重，函数式插件按 install 函数引用去重。
  const pendingKey = plugin.name || plugin.install || plugin;
  const alreadyLoaded = engine._plugins.includes(plugin) || engine._plugins.some(p =>
    (p.name && p.name === plugin.name) ||
    (!p.name && !plugin.name && p.install && p.install === plugin.install));
  // install 返回 Promise 时 finalize 延迟到微任务执行；同步第二次 use() 必须凭
  // 占位集合命中去重，否则同一插件被安装两次、钩子双触发（async 安装竞态）。
  if (alreadyLoaded || engine._pendingPlugins.has(pendingKey)) {
    return engine; // 已注册/安装中，跳过
  }
  // 安装开始前先占位，install 完成（或失败回滚）时再摘除。
  engine._pendingPlugins.add(pendingKey);

  // P3-1: plugin depends/priority 未实现——按依赖关系排序
  if (plugin.depends && plugin.depends.length > 0) {
    for (const dep of plugin.depends) {
      if (!engine._plugins.some(p => p.name === dep)) {
        throw new Error(`Plugin '${plugin.name}' depends on '${dep}' which is not loaded`);
      }
    }
  }

  // #530: install 失败必须回滚本次登记（含 install 内 ctx.on() 追加的钩子），
  // 否则失败插件会以孤儿钩子身份继续参与后续写操作。
  const hooksBefore = new Map();
  if (engine._hooks) {
    for (const [hook, list] of Object.entries(engine._hooks)) hooksBefore.set(hook, list.slice());
  }
  const listenersBefore = engine._eventListeners ? engine._eventListeners.slice() : [];

  // 回滚本次 install 造成的全部登记：插件清单、钩子、事件监听、expose 的 API、私有 store。
  // H7-50：此前只回滚钩子/监听，已 expose 的 API 与私有 store 仍残留为孤儿条目。
  const rollback = () => {
    if (Array.isArray(engine._plugins)) {
      const idx = engine._plugins.indexOf(plugin);
      if (idx !== -1) engine._plugins.splice(idx, 1);
    }
    if (engine._hooks) {
      for (const hook of Object.keys(engine._hooks)) {
        if (!hooksBefore.has(hook)) delete engine._hooks[hook];
        else {
          const before = hooksBefore.get(hook);
          engine._hooks[hook].length = 0;
          for (const entry of before) engine._hooks[hook].push(entry);
        }
      }
    }
    engine._eventListeners = listenersBefore.slice();
    if (plugin.name) {
      getPluginApis(engine).delete(plugin.name);
      if (engine._pluginStores) engine._pluginStores.delete(plugin.name);
      if (engine._pluginHookFns) engine._pluginHookFns.delete(plugin.name);
      if (engine._pluginHookEntries) engine._pluginHookEntries.delete(plugin.name);
      // 回收 install 期间直接挂到引擎实例上的便捷方法（A20-S11-10）。
      for (const k of engine._pluginEngineProps.get(plugin.name) || []) delete engine[k];
      engine._pluginEngineProps.delete(plugin.name);
    }
    engine._pendingPlugins.delete(pendingKey);
  };

  const finalize = () => {
    if (typeof plugin.onEvent === 'function') engine._eventListeners.push(plugin.onEvent);
    // audit7 H7-55：记录 install 内经 ctx.on() 追加的钩子函数引用，
    // 供后续按插件名卸载时精准摘除（声明 hooks 由 plugin.hooks 本身提供）。
    if (!engine._pluginHookFns) engine._pluginHookFns = new Map();
    const addedHookFns = new Set();
    if (!engine._pluginHookEntries) engine._pluginHookEntries = new Map();
    const ownedEntries = [];
    if (engine._hooks) {
      for (const [hook, list] of Object.entries(engine._hooks)) {
        const before = hooksBefore.get(hook);
        const beforeFns = before ? new Set(before.map(e => e.fn)) : new Set();
        const beforeSet = before ? new Set(before) : new Set();
        for (const entry of list) {
          if (!beforeFns.has(entry.fn)) addedHookFns.add(entry.fn);
          // A22-S11-04：按条目对象归属记录，而不是只按函数引用。
          // 同一函数引用被多个插件复用时，条目对象各不相同，卸载一方
          // 只能摘除自己名下的条目，不能连带删掉其它插件的登记项。
          if (!beforeSet.has(entry)) ownedEntries.push(entry);
        }
      }
    }
    engine._pluginHookFns.set(plugin.name, addedHookFns);
    engine._pluginHookEntries.set(plugin.name, ownedEntries);

    engine._pendingPlugins.delete(pendingKey);
    engine._plugins.push(plugin);
    // P3-1: 按 priority 排序插件（数值大的先执行）
    engine._plugins.sort((a, b) => (b.priority || 0) - (a.priority || 0));
    if (plugin.name && plugin.api) getPluginApis(engine).set(plugin.name, plugin.api);
    if (plugin.name) {
      const added = Object.keys(engine).filter(k => !enginePropsBefore.has(k) && !INTERNAL_PROPS.has(k));
      engine._pluginEngineProps.set(plugin.name, added);
    }
  };

  registerHooks(engine, plugin);

  const ctx = buildPluginContext(engine, plugin);

  // 快照 install 前引擎自有可枚举属性；install 期间新增的属性登记为插件所有，
  // 卸载 / 回滚时统一摘除（A20-S11-10）。插件系统自身的内部状态映射受保护，
  // 不计入插件可回收属性。
  const INTERNAL_PROPS = new Set(['_plugins', '_eventListeners', '_pendingPlugins',
    '_pluginApis', '_pluginStores', '_pluginHookFns', '_pluginHookEntries', '_pluginEngineProps', '_hooks']);
  const enginePropsBefore = new Set(Object.keys(engine));
  let ret;
  try {
    ret = typeof plugin.install === 'function' ? plugin.install(engine, ctx) : undefined;
  } catch (e) {
    rollback();
    throw e;
  }

  // 登记前置：钩子 / 事件监听 / API 先在 use() 返回前同步完成，避免调用方拿到
  // _plugins 与 _pluginApis 都为空的半成品引擎。异步 install 若 reject，走同一套
  // 回滚摘除本次登记，并把错误继续透出（此前拒绝分支只 rollback()，错误不留痕迹）。
  finalize();

  if (ret && typeof ret.then === 'function') {
    const pending = Promise.resolve(ret).then(
      () => engine,
      (err) => { rollback(); throw err; }
    );
    // 调用方未 await 时：内部挂 catch 避免悬空 unhandledRejection（H7-51 口径），
    // 同时把错误留痕到引擎，不再静默吞掉（G#2）；await db.use() 仍能拿到该拒绝。
    pending.catch((err) => { engine._lastPluginError = err; });
    return pending;
  }

  return engine;
}

/**
 * audit7 H7-55：按插件名从引擎上卸载插件——摘除其声明钩子与 install 内
 * 追加的钩子、事件监听、对外 API 与私有存储，并从插件清单移除。
 * 与 applyPlugin 对称，供模块管理器在 disable/remove 时回挂到运行中引擎。
 * @returns {boolean} 是否找到并卸载了该插件
 */
function unapplyPlugin(engine, name) {
  if (!engine || !name) return false;
  const plugins = engine._plugins || [];
  const idx = plugins.findIndex(p => p.name === name);
  if (idx === -1) return false;
  const plugin = plugins[idx];

  // A22-S11-07：本插件被卸载后，声明 depends 本插件的其它插件依赖已失效，
  // 必须级联卸载，不能继续在运行引擎上残留执行其钩子/API。
  const dependents = plugins
    .filter(p => p.name !== name && Array.isArray(p.depends) && p.depends.includes(name))
    .map(p => p.name);
  for (const dep of dependents) unapplyPlugin(engine, dep);

  // A22-S11-04：优先按条目对象归属摘除；同一函数引用被多个插件共有时，
  // 另一方的条目对象不同，不会被连带删除。
  const ownedEntries = engine._pluginHookEntries && engine._pluginHookEntries.has(name)
    ? new Set(engine._pluginHookEntries.get(name))
    : null;

  const owned = new Set();
  if (ownedEntries == null) {
    // 回退路径（无条目记录的旧插件）：按函数引用归属。
    if (plugin.hooks) {
      for (const val of Object.values(plugin.hooks)) {
        for (const fn of (Array.isArray(val) ? val : [val])) owned.add(fn);
      }
    }
    if (engine._pluginHookFns && engine._pluginHookFns.has(name)) {
      for (const fn of engine._pluginHookFns.get(name)) owned.add(fn);
    }
  }

  if (engine._hooks) {
    for (const hook of Object.keys(engine._hooks)) {
      engine._hooks[hook] = ownedEntries
        ? engine._hooks[hook].filter(e => !ownedEntries.has(e))
        : engine._hooks[hook].filter(e => !owned.has(e.fn));
    }
  }
  if (engine._eventListeners && typeof plugin.onEvent === 'function') {
    engine._eventListeners = engine._eventListeners.filter(fn => fn !== plugin.onEvent);
  }
  if (engine._pluginApis) engine._pluginApis.delete(name);
  if (engine._pluginStores) engine._pluginStores.delete(name);
  if (engine._pluginHookFns) engine._pluginHookFns.delete(name);
  if (engine._pluginHookEntries) engine._pluginHookEntries.delete(name);
  // 摘除插件 install 期间挂到引擎实例上的便捷方法（A20-S11-10）。
  if (engine._pluginEngineProps && engine._pluginEngineProps.has(name)) {
    for (const k of engine._pluginEngineProps.get(name)) delete engine[k];
    engine._pluginEngineProps.delete(name);
  }

  const selfIdx = plugins.findIndex(p => p.name === name);
  if (selfIdx !== -1) plugins.splice(selfIdx, 1);
  return true;
}

/**
 * 运行某个钩子链。
 * - 任一钩子返回 false → 中止（返回 false），引擎据此跳过本次操作；
 * - native 引擎置 `_forbidReentry`，钩子内再次触发引擎操作会抛 ER_PLUGIN_REENTRY。
 */
/**
 * 执行插件钩子。
 *
 * 返回值契约（#303）：
 *   · 返回 `false` → 中止（调用方按 falsy 判断并放弃操作）
 *   · 返回 `undefined` / `null` → 继续，参数不变
 *   · 返回其它值 → **写回**到对应位置的参数（`beforeInsert` 返回改写后的
 *     data 数组、`beforeUpdate` 返回改写后的 data），后续钩子与实际写入
 *     都使用写回后的值。
 *
 * 此前只识别 `false`，其余返回值一律丢弃 —— 与 PLUGINS.md 承诺的
 * 「修改后 data / false 中止」不符：按文档写的脱敏 / 审计插件静默失效。
 *
 * 写回规则：返回值替换**最后一个**参数（`beforeInsert(table, data[])` 的
 * data、`beforeUpdate(table, id, data)` 的 data）。若返回值是数组且原
 * 最后一个参数也是数组，则整体替换；否则按标量替换。
 *
 * @param {object} engine
 * @param {string} hookName
 * @param {Array} args 初始参数
 * @returns {Promise<boolean>} true=继续，false=中止
 */
function runHooks(engine, hookName, args) {
  const hooks = engine._hooks && engine._hooks[hookName];
  if (!hooks || hooks.length === 0) return true;

  const guard = !!engine._forbidReentry;
  if (guard) {
    if (engine._inHook) {
      throw new Error('ER_PLUGIN_REENTRY: plugin hook "' + hookName +
        '" re-entered native call; plugin must not call engine methods inside its own hook');
    }
    engine._inHook = true;
  }

  return (async () => {
    try {
      // #84：按插件 priority 降序执行（数值大的先跑）。此前只对 engine._plugins
      // 排序，钩子数组本身保持注册顺序，导致 priority 被完全忽略。
      const ordered = hooks.slice().sort((a, b) => (b.priority || 0) - (a.priority || 0));
      for (const entry of ordered) {
        const result = await entry.fn(...args);
        if (result === false) return false;
        // #303：非 false / undefined 的返回值写回参数（PLUGINS.md 契约）
        if (result !== undefined && result !== null && args.length > 0) {
          const last = args.length - 1;
          // 原参数是数组时，只接受数组返回值（否则调用方会拿到非数组而崩）。
          // beforeInsert(table, data[]) → 返回改写后的数组；
          // beforeUpdate(table, id, data) → 返回改写后的 data 对象。
          if (Array.isArray(args[last])) {
            if (Array.isArray(result)) args[last] = result;
          } else if (!Array.isArray(result)) {
            args[last] = result;
          }
        }
      }
      return true;
    } finally {
      if (guard) engine._inHook = false;
    }
  })();
}

module.exports = {
  HOOKS,
  Plugin,
  definePlugin,
  createHookRegistry,
  registerHook,
  registerHooks,
  buildPluginContext,
  applyPlugin,
  unapplyPlugin,
  runHooks,
  getPluginApis,
  getPluginStore
};