const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');
const vm = require('vm');

const DEFAULT_CONFIG_PATH = path.join(os.homedir(), '.config', 'jsql', 'mod.config');
const CONFIG_PATH = process.env.JSQL_MOD_CONFIG || DEFAULT_CONFIG_PATH;

class ModApi {
  constructor(collector) {
    this._collector = collector;
  }

  nameset(name) {
    if (typeof name !== 'string' || !name) {
      throw new Error('nameset: module name must be a non-empty string');
    }
    if (this._collector.nameSet) {
      throw new Error('nameset: module name already declared');
    }
    this._collector.name = name;
    this._collector.nameSet = true;
  }

  priority(n) {
    this._collector.priority = n;
    return this;
  }

  depends(name) {
    // A22-S11-15：入参必须是非空字符串或字符串数组；否则给出模块管理器
    // 自己的可读业务错误，而不是让原生 `for...of` 抛 "name is not iterable"。
    let list;
    if (typeof name === 'string') list = [name];
    else if (Array.isArray(name)) list = name;
    else throw new Error('depends: dependency names must be a non-empty string or an array of strings');
    for (const d of list) {
      if (typeof d !== 'string' || !d) {
        throw new Error('depends: dependency names must be non-empty strings');
      }
    }
    this._collector.depends = [...(this._collector.depends || []), ...list];
    return this;
  }

  api(obj) {
    if (typeof obj !== 'object' || obj === null) {
      throw new Error('api: must be an object');
    }
    this._collector.api = obj;
    return this;
  }

  on(hook, fn) {
    if (typeof fn !== 'function') throw new Error('on: hook must be a function');
    if (!this._collector.hooks[hook]) this._collector.hooks[hook] = [];
    this._collector.hooks[hook].push(fn);
    return this;
  }

  onEvent(fn) {
    if (typeof fn !== 'function') throw new Error('onEvent: must be a function');
    this._collector.onEvent = fn;
    return this;
  }

  install(fn) {
    if (typeof fn !== 'function') throw new Error('install: must be a function');
    this._collector.install = fn;
    return this;
  }
}

class ModuleManager {
  constructor(configPath = CONFIG_PATH) {
    this._configPath = configPath;
    this._modules = [];
    // audit7 H7-55：记录已 applyTo() 的运行中引擎，disable/remove 时回挂卸载。
    this._appliedEngines = new Set();
    this._load();
  }

  _load() {
    try {
      if (!fs.existsSync(this._configPath)) return;
      const data = JSON.parse(fs.readFileSync(this._configPath, 'utf8'));
      if (Array.isArray(data)) {
        this._modules = data;
      } else if (Array.isArray(data.modules)) {
        this._modules = data.modules;
      }
    } catch (e) {
      // P3-20: 配置损坏时静默清空模块表——不应丢弃已有模块
      // 保留已有模块，只记录警告
      console.warn('[mod] Failed to load config, keeping existing modules:', e.message);
    }
  }

  save() {
    const dir = path.dirname(this._configPath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(this._configPath, JSON.stringify({ modules: this._modules }, null, 2), 'utf8');
    // B1: 权限加固失败必须告警，否则配置文件可能以过宽权限落盘
    try { fs.chmodSync(this._configPath, 0o600); }
    catch (e) { console.warn(`[mod] Failed to chmod 0600 on ${this._configPath}: ${e.message}`); }
  }

  list() {
    return this._modules.map(m => ({ ...m }));
  }

  find(name) {
    return this._modules.find(m => m.name === name) || null;
  }

  /** 防止 path traversal：resolved 必须落在 cwd 之下（复用同一边界规则） */
  _assertInsideCwd(filePath) {
    // startsWith(cwd) 不够——/etc/passwd 匹配 /etc 前缀；要求 cwd + sep 前缀
    const resolved = path.resolve(filePath);
    const cwdWithSep = process.cwd() + path.sep;
    if (!resolved.startsWith(cwdWithSep)) {
      throw new Error('Module path outside working directory: ' + filePath);
    }
    return resolved;
  }

  /** 从持久化配置恢复的条目在每次加载前都要重新校验边界；越界则告警并跳过 (#486) */
  _loadStoredModule(entry, strict = false) {
    try {
      this._assertInsideCwd(entry.path);
    } catch (e) {
      if (strict) throw e;
      console.warn(`[mod] Skipping module '${entry.name}': ${e.message}`);
      return null;
    }
    return this._loadModuleFile(entry.path);
  }

  add(address, opts = {}) {
    const resolved = this._assertInsideCwd(address);
    if (!fs.existsSync(resolved)) {
      throw new Error(`Module file not found: ${resolved}`);
    }
    if (fs.statSync(resolved).isDirectory()) {
      throw new Error(`Expected a module file, got directory: ${resolved}`);
    }

    const plugin = this._loadModuleFile(resolved);
    const name = plugin.name;

    if (this.find(name)) {
      throw new Error(`Module already registered: ${name}`);
    }

    const entry = {
      name,
      path: resolved,
      enabled: false,
      priority: plugin.priority || 0,
      depends: plugin.depends || [],
      addedAt: Date.now()
    };
    this._modules.push(entry);
    this.save();
    return { ...entry };
  }

  enable(name, opts = {}) {
    const m = this.find(name);
    if (!m) throw new Error(`Module not found: ${name}. Use 'jsql mod add --address <path>' first.`);
    if (m.enabled) return { ...m, ok: true, message: 'already enabled' };

    const enabling = this._enablingStack || (this._enablingStack = new Set());
    if (enabling.has(name)) throw new Error(`Circular module dependency: ${[...enabling, name].join(' -> ')}`);
    enabling.add(name);

    try {
      const plugin = this._loadStoredModule(m, true);

      if (plugin.depends && plugin.depends.length > 0) {
        for (const dep of plugin.depends) {
          const depMod = this.find(dep);
          if (!depMod) throw new Error(`Module '${name}' depends on '${dep}' which is not registered`);
          if (!depMod.enabled && opts.withDeps !== false) {
            this.enable(dep, opts);
          }
        }
      }

      m.enabled = true;
      m.priority = plugin.priority || m.priority || 0;
      this.save();
      // S11-13：对已经 applyTo 的运行中引擎同步装载后启用的模块（与 disable 时
      // 反向 unapply 对称），否则新模块只对未来新建引擎生效。
      for (const engine of this._appliedEngines) {
        try {
          if (plugin && engine && typeof engine.use === 'function') engine.use(plugin);
        } catch (e) {
          if (process.env.JSQL_DEBUG) console.warn(`[mod] applying '${name}' to running engine failed: ${e.message}`);
        }
      }
      return { ...m, ok: true };
    } finally {
      enabling.delete(name);
    }
  }

  disable(name) {
    const m = this.find(name);
    if (!m) throw new Error(`Module not found: ${name}`);
    if (!m.enabled) return { ...m, ok: true, message: 'already disabled' };
    // P3-21: 不应全量 require 所有模块来检查依赖——只检查已启用的
    for (const other of this._modules) {
      if (!other.enabled) continue;
      let plugin;
      try {
        plugin = this._loadStoredModule(other);
      } catch (e) {
        // #539: 回扫只读 depends 声明，个别损坏的依赖模块不应阻断
        // 目标模块自身的禁用；跳过该模块，继续处理其余级联项。
        console.warn(`[mod] Skipping broken module '${other.name}' during disable('${name}'): ${e.message}`);
        continue;
      }
      if (!plugin) continue;
      if (plugin.depends && plugin.depends.includes(name)) {
        this.disable(other.name);
      }
    }
    m.enabled = false;
    this.save();
    // audit7 H7-55：持久态置禁用后，同步从所有已应用的运行中引擎卸载该模块，
    // 避免内存态引擎继续执行其钩子/API（此前只有新建引擎才反映禁用结果）。
    for (const engine of this._appliedEngines) this.unapply(name, engine);
    return { ...m, ok: true };
  }

  enableAll() {
    const names = this._modules.map(m => m.name);
    for (const name of names) {
      try { this.enable(name); } catch (e) { /* skip failed */ }
    }
    this.save();
    return this.list().filter(m => m.enabled).length;
  }

  disableAll() {
    for (const m of this._modules) m.enabled = false;
    this.save();
    // A22-S11-06：与 disable() 对称——持久态置禁用后，同步从所有已应用的
    // 运行中引擎卸载模块钩子/API；否则已运行引擎继续执行被禁用模块的钩子。
    for (const engine of this._appliedEngines) {
      for (const m of this._modules) this.unapply(m.name, engine);
    }
    return this._modules.length;
  }

  applyTo(db) {
    this._appliedEngines.add(db);
    // 引擎 close() 后必须从跟踪集合反向摘除：否则 disable/remove 遍历该集合时
    // 会对已关闭引擎调 unuse，既残留引用又在无效引擎上空转卸载。
    // 去重按本 manager 实例的 WeakSet 进行——引擎可能被多个 manager（含数据库
    // 构造时的自动 manager）分别 applyTo，不能共用一个挂在 db 上的标记。
    if (!this._closeWrapped) this._closeWrapped = new WeakSet();
    if (typeof db?.close === 'function' && !this._closeWrapped.has(db)) {
      this._closeWrapped.add(db);
      const origClose = db.close.bind(db);
      const self = this;
      db.close = function (...args) {
        self._appliedEngines.delete(db);
        return origClose(...args);
      };
    }
    const enabled = this._sortEnabled();
    for (const entry of enabled) {
      // #384: 逐模块失败隔离，与 enableAll() 口径对齐——单个模块
      // 加载/安装抛错只跳过该模块，不阻断排在后面的其它已启用模块。
      try {
        const plugin = this._loadStoredModule(entry);
        if (!plugin) continue;
        db.use(plugin);
      } catch (e) {
        if (process.env.JSQL_DEBUG) console.warn(`[mod] Skipping module '${entry.name}' in applyTo: ${e.message}`);
      }
    }
    return db;
  }

  /**
   * audit7 H7-55：从指定运行中引擎卸载某个模块对应的插件
   * （钩子/监听/API/store 一并摘除）；引擎侧无卸载能力时静默跳过。
   */
  unapply(name, engine) {
    if (!engine || typeof engine.unuse !== 'function') return;
    try { engine.unuse(name); } catch (e) {
      if (process.env.JSQL_DEBUG) console.warn(`[mod] unapply '${name}' failed: ${e.message}`);
    }
  }

  api(name) {
    const m = this.find(name);
    if (!m) throw new Error(`Module not found: ${name}`);
    const plugin = this._loadStoredModule(m, true);
    return plugin.api || null;
  }

  _sortEnabled() {
    const enabled = this._modules.filter(m => m.enabled).map(m => ({ ...m }));
    const resolved = new Set();
    const order = [];
    const cache = new Map();

    const resolve = (name, chain) => {
      if (resolved.has(name)) return 0;
      const entry = enabled.find(m => m.name === name);
      if (!entry) return 0;
      if (chain.has(name)) throw new Error(`Circular module dependency: ${[...chain, name].join(' -> ')}`);

      let plugin;
      if (cache.has(entry.path)) {
        plugin = cache.get(entry.path);
      } else {
        plugin = this._loadStoredModule(entry);
        if (!plugin) return 0; // 越界条目不参与排序与应用
        cache.set(entry.path, plugin);
      }

      let maxDepDepth = -1;
      for (const dep of (plugin.depends || [])) {
        const d = resolve(dep, new Set([...chain, name]));
        maxDepDepth = Math.max(maxDepDepth, d);
      }
      resolved.add(name);
      order.push({ entry, depth: maxDepDepth + 1 });
      return maxDepDepth + 1;
    };

    for (const entry of enabled) resolve(entry.name, new Set());

    // 依赖深度优先，同层按 priority 排序：保证被依赖方始终先应用
    order.sort((a, b) => a.depth - b.depth || (a.entry.priority || 0) - (b.entry.priority || 0));
    return order.map(o => o.entry);
  }

  remove(name) {
    const idx = this._modules.findIndex(m => m.name === name);
    if (idx === -1) throw new Error(`Module not found: ${name}`);
    const [removed] = this._modules.splice(idx, 1);
    this.save();
    // audit7 H7-55：移除后同步从已应用的运行中引擎卸载，残留钩子/API 一并摘除。
    for (const engine of this._appliedEngines) this.unapply(name, engine);
    return removed;
  }

  get(name) {
    const m = this.find(name);
    if (!m) throw new Error(`Module not found: ${name}`);
    return this._loadStoredModule(m, true);
  }

  _loadModuleFile(filePath) {
    const ext = path.extname(filePath).toLowerCase();

    if (ext === '.json') {
      let obj;
      try {
        obj = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      } catch (e) {
        throw new Error(`Cannot parse module JSON '${filePath}': ${e.message} (expect a JSON module definition object, e.g. {"name":"my-module","onEvent":{...}})`);
      }
      return {
        name: obj.name || path.basename(filePath, ext),
        ...obj
      };
    }

    // JS 模块默认在受限 vm 沙箱中运行：不暴露 require/process/Buffer。
    // 需要这些能力时必须显式设置 JSQL_ALLOW_UNSAFE_MODULES=1（信任该模块）。
    const resolved = path.isAbsolute(filePath) ? filePath : require.resolve(filePath);
    delete require.cache[resolved];
    let plugin;
    // H7-54：文档承诺的 `jsql.mod` 构建器（nameset/on/priority/…）此前从未注入
    // 沙箱，ModApi 是死代码，两种模式都报 `jsql is not defined`。这里把绑定到
    // 当前模块条目的 ModApi 实例挂进沙箱上下文，收集到的声明在加载后合并。
    const collector = {
      hooks: {}, name: null, nameSet: false,
      priority: null, depends: null, api: null, onEvent: null, install: null,
    };
    const modApi = new ModApi(collector);
    try {
      const code = fs.readFileSync(resolved, 'utf8');
      const unsafe = process.env.JSQL_ALLOW_UNSAFE_MODULES === '1';
      // 空对象作为沙箱：module/exports 在沙箱内部创建，避免把宿主对象带进去
      const context = vm.createContext(Object.create(null), {
        codeGeneration: { strings: unsafe, wasm: unsafe },
      });
      context.__filename = resolved;
      context.__dirname = path.dirname(resolved);
      context.jsql = { mod: modApi };
      if (unsafe) {
        context.require = require;
        context.process = process;
        context.Buffer = Buffer;
        context.console = console;
      }
      vm.runInContext(
        'globalThis.module = { exports: {} }; globalThis.exports = module.exports;' +
        (unsafe ? '' : 'globalThis.console = Object.freeze({ log(){}, info(){}, warn(){}, error(){} });'),
        context,
        { timeout: 1000 }
      );
      vm.runInContext(code, context, { filename: resolved, timeout: 5000 });
      plugin = vm.runInContext('module.exports', context, { timeout: 1000 });
    } catch (e) {
      const hint = process.env.JSQL_ALLOW_UNSAFE_MODULES !== '1' && /is not defined/.test(e.message || '')
        ? '\nJS modules run in a restricted sandbox. Set JSQL_ALLOW_UNSAFE_MODULES=1 to allow require/process/Buffer (trusted code only).'
        : '';
      throw new Error(`Failed to load module ${filePath}: ${e.message}${hint}`);
    }
    if (typeof plugin === 'function') {
      plugin = { install: plugin, name: path.basename(filePath, ext) };
    }
    if (!plugin.name) plugin.name = collector.name || path.basename(filePath, ext);
    // 合并 `jsql.mod` 构建器收集到的声明（module.exports 对象形式与构建器可混用）。
    if (collector.priority != null) plugin.priority = collector.priority;
    if (collector.depends) plugin.depends = collector.depends;
    if (collector.api) plugin.api = collector.api;
    if (collector.onEvent) plugin.onEvent = collector.onEvent;
    if (collector.install) plugin.install = collector.install;
    for (const [hook, fns] of Object.entries(collector.hooks || {})) {
      const existing = plugin.hooks ? plugin.hooks[hook] : null;
      const base = existing == null ? [] : Array.isArray(existing) ? existing : [existing];
      plugin.hooks = plugin.hooks || {};
      plugin.hooks[hook] = base.concat(fns);
    }
    return plugin;
  }
}

module.exports = { ModuleManager, ModApi, CONFIG_PATH };
