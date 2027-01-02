/*
 * JSQL-NEO built-in web UI: zero-dependency HTTP management console.
 *
 *   const { WebUI } = require('jsql-neo');
 *   const ui = new WebUI({ port: 8080, dataDir: './data' });
 *   await ui.start();
 *
 * Routes:
 *   GET  /                       management console (HTML, no external deps)
 *   GET  /api/databases          [{name, tables, rows}]
 *   GET  /api/tables?db=name     {tables: [{name, count}]}
 *   POST /api/query  {db, sql}   {columns, rows, rowCount, ok, error?}
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Database = require('./database');
const { executeSQL } = require('./sql');

const PAGE = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>JSQL-NEO</title>
<style>
:root { color-scheme: dark; }
body { margin: 0; font: 14px/1.5 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; background: #0d1117; color: #e6edf3; display: flex; height: 100vh; }
.side { width: 260px; border-right: 1px solid #21262d; padding: 12px; overflow: auto; }
.main { flex: 1; display: flex; flex-direction: column; }
h1 { font-size: 15px; margin: 4px 0 12px; }
h2 { font-size: 12px; color: #8b949e; text-transform: uppercase; letter-spacing: 1px; margin: 14px 0 6px; }
.db { cursor: pointer; padding: 3px 6px; border-radius: 6px; }
.db:hover, .db.active { background: #1f6feb33; }
.db .rows { color: #8b949e; font-size: 12px; }
.tbl { cursor: pointer; padding: 2px 6px 2px 18px; color: #79c0ff; border-radius: 4px; }
.tbl:hover { background: #21262d; }
textarea { flex: 1; margin: 12px; padding: 10px; background: #010409; color: #e6edf3; border: 1px solid #21262d; border-radius: 8px; resize: none; font: inherit; }
.actions { padding: 0 12px; }
button { background: #238636; border: 0; color: #fff; padding: 6px 16px; border-radius: 6px; cursor: pointer; font: inherit; }
button:hover { background: #2ea043; }
button:disabled { background: #21262d; cursor: wait; }
.status { padding: 0 12px 10px; color: #8b949e; min-height: 20px; }
table { border-collapse: collapse; width: 100%; font-size: 13px; }
th, td { border: 1px solid #21262d; padding: 4px 8px; text-align: left; white-space: pre; }
th { background: #161b22; position: sticky; top: 0; }
tr:nth-child(even) td { background: #0d1117; }
.result { flex: 1.4; overflow: auto; margin: 0 12px 12px; border: 1px solid #21262d; border-radius: 8px; background: #010409; }
.err { color: #f85149; padding: 10px; }
.ok { color: #3fb950; }
</style>
</head>
<body>
<!-- 🎄 Merry Christmas from JSQL-NEO — psst: try SELECT xmas(); -->
<div id="authbar" style="display:none;position:fixed;top:0;left:0;right:0;z-index:10;background:#161b22;border-bottom:1px solid #30363d;padding:8px 12px;">
  需要访问令牌（服务端以 --auth-token 启动）：<input id="token" type="password" placeholder="Bearer token" style="background:#010409;color:#e6edf3;border:1px solid #30363d;border-radius:4px;padding:3px 6px;">
  <button onclick="saveToken()">保存并连接</button>
  <span id="authmsg" style="color:#8b949e;font-size:12px;margin-left:8px;"></span>
</div>
<div class="side">
  <h1>JSQL-NEO</h1>
  <h2>Databases</h2>
  <div id="dbs"></div>
  <h2>Tables</h2>
  <div id="tbls"></div>
</div>
<div class="main">
  <textarea id="sql" spellcheck="false" placeholder="SELECT * FROM t LIMIT 100">SELECT 1</textarea>
  <div class="actions">
    <button id="run" onclick="run()">Run (Ctrl+Enter)</button>
  </div>
  <div class="status" id="status"></div>
  <div class="result" id="res"></div>
</div>
<script>
// 🎄 只在 DevTools 控制台露面的圣诞彩蛋
console.log('%c🎄 Merry Christmas & Happy Holidays! — psst: SELECT xmas();', 'font-size:14px;color:#3fb950');
let dbs = [], cur = null;
// audit17 U7-08：服务端配了 --auth-token 时，控制台会在收到 401 后显示令牌输入条；
// 令牌只保存在本机 localStorage，并在每次 /api/* 请求附加 Authorization: Bearer。
let authToken = '';
try { authToken = localStorage.getItem('jsql_auth_token') || ''; } catch (_) { authToken = ''; }
function withAuth(h) {
  const out = Object.assign({}, h || {});
  if (authToken) out['Authorization'] = 'Bearer ' + authToken;
  return out;
}
function showAuth(msg) {
  const bar = document.getElementById('authbar');
  if (bar) bar.style.display = 'block';
  const m = document.getElementById('authmsg');
  if (m && msg) m.textContent = msg;
  const inp = document.getElementById('token');
  if (inp && !inp.value) inp.value = authToken;
}
function saveToken() {
  const inp = document.getElementById('token');
  const v = inp ? inp.value.trim() : '';
  authToken = v;
  try { if (v) localStorage.setItem('jsql_auth_token', v); else localStorage.removeItem('jsql_auth_token'); } catch (_) {}
  const bar = document.getElementById('authbar');
  if (bar) bar.style.display = 'none';
  load();
}
// LOCAL-ONLY: 浏览器同源请求（/api/*），不访问任何外部网络。
const q = async (u, o) => {
  const opts = Object.assign({}, o || {});
  opts.headers = withAuth(opts.headers);
  const r = await fetch(u, opts);
  if (r.status === 401) {
    showAuth('令牌缺失或无效，请输入服务端 --auth-token 的值。');
    try { return await r.json(); } catch (_) { return { ok: false, error: 'unauthorized' }; }
  }
  return r.json();
};
function esc(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
async function load() {
  const r = await q('/api/databases');
  dbs = Array.isArray(r) ? r : (Array.isArray(r && r.databases) ? r.databases : []);
  if (!dbs.length) return;
  const el = document.getElementById('dbs');
  el.innerHTML = dbs.map(d => '<div class="db" onclick="openDb(' + esc(d.name) + ')">' + esc(d.name) + ' <span class="rows">(' + d.tables + ' tbl)</span></div>').join('');
  if (!cur && dbs.length) openDb(dbs[0].name);
}
async function openDb(n) {
  cur = n;
  document.querySelectorAll('.db').forEach(e => e.classList.toggle('active', e.textContent.indexOf(n) === 0));
  const r = await q('/api/tables?db=' + encodeURIComponent(n));
  document.getElementById('tbls').innerHTML = r.tables.map(t =>
    '<div class="tbl" onclick="sel(' + esc(t.name) + ')">' + esc(t.name) + ' (' + t.count + ')</div>').join('');
}
function sel(n) { document.getElementById('sql').value = 'SELECT * FROM ' + n + ' LIMIT 100'; run(); }
async function run() {
  const sql = document.getElementById('sql').value;
  if (!cur || !sql.trim()) return;
  const btn = document.getElementById('run'); btn.disabled = true;
  const st = document.getElementById('status'); st.innerHTML = 'running...';
  try {
    const r = await q('/api/query', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ db: cur, sql }) });
    st.innerHTML = r.ok ? '<span class="ok">ok</span> ' + r.rowCount + ' row(s), ' + r.ms + 'ms' : '<span class="err">' + esc(r.error) + '</span>';
    if (r.columns && r.columns.length) {
      let h = '<table><tr>' + r.columns.map(c => '<th>' + esc(c) + '</th>').join('') + '</tr>';
      h += r.rows.map(row => '<tr>' + row.map(c => '<td>' + (c === null ? '<i>NULL</i>' : esc(c)) + '</td>').join('') + '</tr>').join('');
      document.getElementById('res').innerHTML = h + '</table>';
    } else if (r.affected !== undefined) {
      document.getElementById('res').innerHTML = '<p class="ok">' + r.affected + ' row(s) affected</p>';
    }
  } catch (e) { st.innerHTML = '<span class="err">' + esc(e.message) + '</span>'; }
  btn.disabled = false;
}
document.addEventListener('keydown', e => { if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') run(); });
load();
</script>
</body>
</html>
`;

// #488：写接口请求体上限（默认 2MB），可按部署需要调小
const MAX_QUERY_BODY = 2 * 1024 * 1024;

// A23-S9-16：JSON / 错误响应统一声明 UTF-8，与根 HTML 编码口径一致。
const JSON_CONTENT_TYPE = 'application/json; charset=utf-8';

// A23-S9-03：Redis 快照名（文件与目录形态统一排除，不作为 SQL 库枚举/打开）。
const SNAPSHOT_NAMES = new Set(['data.rdb', 'data.rdb.json']);

function readQueryBody(req, maxBytes) {
  return new Promise((resolve) => {
    let size = 0, settled = false;
    const chunks = [];
    const finish = (value) => { if (!settled) { settled = true; resolve(value); } };
    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > maxBytes) return finish({ tooLarge: true });
      chunks.push(chunk);
    });
    req.on('end', () => finish({ body: Buffer.concat(chunks).toString('utf8') }));
    req.on('error', () => finish({ error: true }));
    req.on('aborted', () => finish({ error: true }));
  });
}

class WebUI {
  constructor(opts = {}) {
    this.port = opts.port !== undefined ? opts.port : 8080;
    this.dataDir = opts.dataDir || '.';
    this.readonly = !!opts.readonly;
    this.host = opts.host || '127.0.0.1';
    // A20-S8-02：解析器缺值可能把令牌置成布尔 true；非字符串令牌按未配置处理，
    // 避免 Buffer.from(true) 在鉴权比较时抛 TypeError 被外层兜底成 500。
    let token = opts.authToken || process.env.JSQL_AUTH_TOKEN || null;
    if (token != null && typeof token !== 'string') token = null;
    this.authToken = token;
    this.noAuth = !!opts.noAuth;   // 显式免认证（仅本地开发/测试用）
    this.allowOrigin = opts.allowOrigin || null;
      this.echoOrigin = false;
      // A22-S9-03：maxBody 必须是有限正数。0 不再被 `||` 兜底成默认 2MB，负数也不再
      // 把任意微小请求体在首个 chunk 即误判 413；非法取值在构造期显式报错。
      if (opts.maxBody === undefined) {
        this.maxBody = MAX_QUERY_BODY;
      } else if (typeof opts.maxBody !== 'number' || !Number.isFinite(opts.maxBody) || opts.maxBody <= 0) {
        throw new Error('maxBody must be a finite positive number (request body size limit in bytes)');
      } else {
        this.maxBody = opts.maxBody;
      }
      // A22-S9-15：dataDir 若已存在且不是目录（普通文件/符号链接到文件），属于部署
      // 配置错误，构造期即明确报错；枚举时再兜底，避免 ENOTDIR 系统调用名透传到 HTTP。
      try {
        const dirStat = fs.statSync(this.dataDir);
        if (!dirStat.isDirectory()) {
          throw new Error('dataDir must be a directory, but a non-directory path was configured');
        }
      } catch (e) {
        if (e && /dataDir must be a directory/.test(e.message || '')) throw e;
        /* 路径尚未落盘：保持 listDatabases() 返回空清单的既有行为 */
      }
      // A23-S9-04：Bearer 失败计数 / 临时锁定，口径对齐 mysql_server 的 maxAuthFails；
      // 可经 opts.maxAuthFails 覆盖，默认允许少量错误探测后再锁定，避免误伤正常手输场景。
      this.maxAuthFails = Number.isInteger(opts.maxAuthFails) && opts.maxAuthFails > 0
        ? opts.maxAuthFails : 5;
      this.authLockoutMs = Number.isFinite(opts.authLockoutMs) && opts.authLockoutMs > 0
        ? opts.authLockoutMs : 60000;
      this._authFails = new Map();
    this.cache = new Map();
  }

  // #T1 冷启动：仅当监听回环地址、未显式配置 CORS、且请求来自同源页面时，
  // 未配置 token 的本地开发请求才免认证；跨源（带非同源 Origin）仍拒绝。
  // A22-S15-02 / S15-04：统一鉴权判断。
  // - noAuth:true 整体关闭鉴权，优先于 authToken（两者冲突时以显式免认证为准）；
  // - 未配置 token 时，仅回环同源页面放行；
  // - 配置了 token 时按 Bearer 令牌做时序安全比较。
  // 返回 null 表示放行，否则返回应回给客户端的拒绝原因。
  _authDenial(req) {
    if (this.noAuth) return null;
    if (!this.authToken) {
      return this._isLoopbackSameOrigin(req.headers.origin) ? null : 'API auth not configured';
    }
    const provided = String(req.headers.authorization || '').trim();
    const m = /^(\S+)\s+(.+)$/.exec(provided);
    const scheme = m ? m[1].toLowerCase() : '';
    const token = scheme === 'bearer' ? m[2].trim() : '';
    const a = Buffer.from(token);
    const b = Buffer.from(this.authToken);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return 'unauthorized';
    return null;
  }

  _sendUnauthorized(res, corsOrigin, msg) {
    const headers = { 'Content-Type': 'application/json' };
    // A20-S9-08：401 必须带 WWW-Authenticate 质询头，告知客户端认证方案。
    headers['WWW-Authenticate'] = 'Bearer realm="jsql-neo"';
    if (corsOrigin) {
      headers['Access-Control-Allow-Origin'] = corsOrigin;
      headers['Vary'] = 'Origin';
    }
    res.writeHead(401, headers);
    res.end(JSON.stringify({ ok: false, error: msg }));
  }

  _isLoopbackHost(h) {
    return ['127.0.0.1', 'localhost', '::1'].includes(String(h || '').toLowerCase());
  }

  _isLoopbackSameOrigin(origin) {
    if (this.allowOrigin) return false;
    if (!this._isLoopbackHost(this.host)) return false;
    if (!origin) return true; // 浏览器同源 GET / 导航通常不带 Origin；无 Origin 按同源处理
    let o;
    try { o = new URL(origin); } catch (_) { return false; }
    if (!this._isLoopbackHost(o.hostname)) return false;
    const addr = this.server && this.server.address && this.server.address();
    if (o.port && addr && typeof addr.port === 'number' && Number(o.port) !== addr.port) return false;
    return true;
  }

  // audit14 F07：目录模式库（hybrid/disk，`<name>/meta.json`）与旧版单文件 `<name>.json`
  // 都要能枚举并打开；此前只扫顶层 `*.json`，目录库在控制台不可见、打开即 404。
  _withinRoot(root, p) {
    const rel = path.relative(root, p);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  }

  // 真实路径归一化：不存在/不可读时返回 null。
  _real(p) {
    try { return fs.realpathSync(p); } catch (_) { return null; }
  }

  // 引擎库文件标记：磁盘落盘的引擎快照带 __format__ / __schema__；非本产品的
  // 备份/配置 JSON 没有这些标记，不能被当作 SQL 库打开，更不能在 stop() 时被快照回写。
  static _isManagedDb(parsed) {
    return !!(parsed && typeof parsed === 'object' && (parsed.__schema__ || parsed.__format__));
  }

  _dbEntry(name) {
    // A20-S9-01：库名必须是字符串且不得越出 dataDir。裸 `.` / `..`、含路径分隔符
    // 的名字一律拒绝；拼路径后再用 resolve 归一化并校验仍落在 dataDir 之内，
    // 避免把引擎解析到配置数据目录之外（穿越写入库文件）。
    const invalid = () => {
      const e = new Error('invalid database name');
      e.code = 'INVALID_DB_NAME';
      return e;
    };
    if (typeof name !== 'string' || name.length === 0) throw invalid();
    if (name === '.' || name === '..' || /[\/\\]/.test(name)) throw invalid();
    if (!/^[A-Za-z0-9_.-]+$/.test(name)) throw invalid();
    // A23-S9-03：Redis 快照名（文件/目录形态统一排除），不能当引擎打开。
    if (SNAPSHOT_NAMES.has(name)) {
      throw new Error('database not found: ' + name);
    }
    const root = path.resolve(this.dataDir);
    const rootReal = this._real(root) || root;
    const dir = path.resolve(root, name);
    if (!this._withinRoot(root, dir)) throw new Error('invalid database name');
    // A21-S9-02：lstat 先识别符号链接——指向目录外的软链不得跟随；词法校验之外再按
    // realpath 复核，确保解析后的真实路径仍落在 dataDir 之内。
    let dirLstat = null;
    try { dirLstat = fs.lstatSync(dir); } catch (_) { /* 目录尚未落盘 */ }
    if (dirLstat && dirLstat.isSymbolicLink()) throw new Error('invalid database name');
    if (dirLstat && dirLstat.isDirectory()) {
      const realDir = this._real(dir);
      if (realDir && !this._withinRoot(rootReal, realDir)) throw new Error('invalid database name');
      return { kind: 'dir', path: dir };
    }
    // data.rdb.json 是 Redis 快照（jsql redis / serve 写入），不是 SQL 数据库；
    // 直接请求 db=data.rdb 也不能把它当引擎打开（否则会新建 .lock 并可能覆写快照）。
    if (name === 'data.rdb') throw new Error('database not found: ' + name);
    const file = path.resolve(root, name + '.json');
    if (!this._withinRoot(root, file)) throw new Error('invalid database name');
    if (fs.existsSync(file)) {
      let fileLstat = null;
      try { fileLstat = fs.lstatSync(file); } catch (_) { /* ignore */ }
      if (fileLstat && fileLstat.isSymbolicLink()) throw new Error('invalid database name');
      // A21-S9-01：文件必须带引擎库标记，否则视为非库文件（备份/配置 JSON），不纳入缓存引擎。
      let parsed = null;
      try { parsed = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { parsed = null; }
      if (WebUI._isManagedDb(parsed)) {
        const realFile = this._real(file);
        if (realFile && !this._withinRoot(rootReal, realFile)) throw new Error('invalid database name');
        return { kind: 'file', path: file };
      }
    }
    throw new Error('database not found: ' + name);
  }

  dbPath(name) {
    return this._dbEntry(name).path;
  }

  _hasMetaFile(dir) {
    try {
      const metaPath = path.join(dir, 'meta.json');
      if (!fs.existsSync(metaPath)) return false;
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      return !!(meta && typeof meta === 'object');
    } catch (_) { return false; }
  }

  _entryAlive(entry) {
    try {
      const st = fs.statSync(entry.path);
      return entry.kind === 'dir' ? st.isDirectory() : st.isFile();
    } catch (_) { return false; }
  }

  _evictCached(name) {
    const cached = this.cache.get(name);
    this.cache.delete(name);
    if (!cached) return;
    try {
      // 陈旧实例（磁盘文件已被外部删除/替换）不得回写磁盘——否则 stop()/close() 的
      // 快照保存会把已删除的库文件重新落盘；这里只清定时器、关 WAL 句柄并释放文件锁。
      if (cached._autoSaveTimer) { clearTimeout(cached._autoSaveTimer); cached._autoSaveTimer = null; }
      if (cached._monitorTimer) { clearInterval(cached._monitorTimer); cached._monitorTimer = null; }
      if (cached._flushTimer) { clearTimeout(cached._flushTimer); cached._flushTimer = null; }
      if (typeof cached._walCloseFd === 'function') cached._walCloseFd();
      if (typeof cached._releaseLock === 'function') cached._releaseLock();
    } catch (_) { /* ignore */ }
  }

  async db(name) {
    let entry;
    try { entry = this._dbEntry(name); }
    catch (e) {
      // A20-S9-11：磁盘文件已被外部移除/替换时，陈旧缓存实例不得继续复用。
      if (this.cache.has(name)) this._evictCached(name);
      throw e;
    }
    const cached = this.cache.get(name);
    if (cached) {
      if (!this._entryAlive(entry)) this._evictCached(name);
      else return cached;
    }
    // 目录库按 hybrid 目录存储打开（与 multiserver/mysql_server 同一口径），单文件库维持旧文件模式。
    const db = entry.kind === 'dir'
      ? new Database(entry.path, { mode: 'hybrid', autoSave: !this.readonly })
      : new Database(entry.path, { autoSave: !this.readonly });
    if (db.loadDatabase) await db.loadDatabase();
    this.cache.set(name, db);
    return db;
  }

  listDatabases() {
    let entries;
    try {
      if (!fs.existsSync(this.dataDir)) return [];
      entries = fs.readdirSync(this.dataDir);
    } catch (e) {
      // A22-S9-15：dataDir 不是可读目录属于部署配置错误；对外只给明确文案，不透传
      // ENOTDIR / scandir 等内部系统调用名。
      throw new Error('dataDir is not a readable directory');
    }
    const out = [];
    for (const f of entries) {
      if (f.endsWith('.lock')) continue;
      // 排除 Redis 快照与内部临时文件；它们不是 SQL 库，不应出现在库清单里。
        if (SNAPSHOT_NAMES.has(f)) continue;
        // A21-S9-13：清单口径与 _dbEntry 库名字符集一致；含空格/引号等非法字符的
        // 条目不得列为幻影库。
        if (!/^[A-Za-z0-9_.-]+$/.test(f)) continue;
      const p = path.join(this.dataDir, f);
      let st;
      try { st = fs.lstatSync(p); } catch (_) { continue; }
      // A21-S9-02：目录内符号链接（指向外部目标）不枚举、不打开。
      if (st.isSymbolicLink()) continue;
      if (st.isFile() && f.endsWith('.json')) {
        try {
          // #365：旧实现只看前 4KB 并用引号数估算表数，schema 头不在前 4KB 或
          // 有嵌套定义时结果完全失真（实测单表被报成 5 张）。改为完整解析并取 __schema__ 的键数。
          const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
          // A21-S9-01：无引擎库标记的非库 JSON（备份/配置）不进清单。
          if (!WebUI._isManagedDb(parsed)) continue;
          const schema = parsed && parsed.__schema__ && typeof parsed.__schema__ === 'object' ? parsed.__schema__ : {};
          out.push({ name: f.slice(0, -5), tables: Object.keys(schema).length });
        } catch (_) { continue; }
      } else if (st.isDirectory()) {
        // A23-S9-02：只有含可解析 meta.json 的目录才是合法目录库；无 meta.json 的
        // 普通子目录（backups/uploads 等）是幻影数据库，不在清单中枚举。
        if (!this._hasMetaFile(p)) continue;
        let tables = 0;
        try {
          const meta = JSON.parse(fs.readFileSync(path.join(p, 'meta.json'), 'utf8'));
          tables = meta.tables && typeof meta.tables === 'object' ? Object.keys(meta.tables).length : 0;
        } catch (_) { tables = 0; }
        out.push({ name: f, tables });
      }
    }
    return out;
  }

  tableList(db) {
    // audit14 F07：目录模式（hybrid/disk）表是懒加载，_tables 未物化；走 getTables() 统一
    // 触发 _ensureTable，与 SHOW TABLES / information_schema 同一清单口径。
    const names = typeof db.getTables === 'function'
      ? db.getTables()
      : Object.keys(db._tables || {});
    return names
      .filter(n => n !== '__meta__')  // audit13 C/01：内部迁移记账表不进用户表清单
      .map(name => {
        const t = db._tables[name] || db[name];
        return {
          name,
          count: (t && (t._rows || t.rows) || []).length,
        };
      });
  }

  // A20-S9-03 / S9-13：按端点登记允许的方法，方法不匹配回 405，OPTIONS 预检据此生成 Allow。
  _allowedMethods(pathname) {
    switch (pathname) {
      case '/api/query': return ['POST'];
      case '/api/databases':
        return ['GET'];
      case '/api/tables': return ['GET', 'DELETE'];
      case '/health': return ['GET'];
      case '/': return ['GET'];
      default: return null;
    }
  }

  _optionsMethods(pathname) {
    const allow = this._allowedMethods(pathname);
    return allow ? allow.concat(['OPTIONS']) : ['GET', 'POST', 'OPTIONS'];
  }

  // A20-S9-04：只读模式下拒绝 DDL/DML 写语句（HTTP 层语句级守卫）。
  // A21-S9-03：补 RENAME TABLE——目录改名与表改名同属目录/数据变更，此前漏网可在 readonly 下执行。
  _isWriteStatement(sql) {
    return /^\s*(CREATE|INSERT|UPDATE|DELETE|DROP|ALTER|TRUNCATE|REPLACE|RENAME)\b/i.test(sql);
  }

  // A20-S9-02 / S9-10：引擎抛来的错误按性质映射 4xx（客户端构造错误）或 500（内部异常）；
  // 策略拦截对外脱敏，不暴露内部构造选项名。
  _classifySqlError(e) {
    const msg = String((e && e.message) || e);
    if (/blocked by security policy/i.test(msg)) {
      // A22-S9-05：区分破坏性守卫（DROP/TRUNCATE/无 WHERE 的 UPDATE/DELETE，引擎错误码
      // 1175）与多语句堆叠守卫；两类拦截对外文案不再混为一谈。
      const destructive = (e && e.code === 1175) ||
        /DROP\b|TRUNCATE|without WHERE|destructive/i.test(msg);
      if (destructive) {
        return { status: 400, message: 'SQL statement blocked by security policy: destructive statement (DROP/TRUNCATE/DELETE/UPDATE without WHERE) is not allowed through this channel' };
      }
      return { status: 400, message: 'SQL statement blocked by security policy: stacked statements are not allowed in one call' };
    }
    if (e && e.code !== undefined && e.code !== null) {
      // JSQL_Error 引擎错误码：表/列/约束/语法等属于客户端请求错误。
      if (e.code === 1146) return { status: 404, message: msg };
      return { status: 400, message: msg };
    }
    if (/Expected SQL statement|syntax|Unknown column|doesn't exist|Duplicate entry|Cannot|Invalid|Incorrect|truncated|Out of range|doesn't have|cannot be null|not enough|too many/i.test(msg)) {
      return { status: 400, message: msg };
    }
    // A21-S9-04：注释被安全策略禁用、解析器 "Expected value/..."、参数不足等调用方
    // 构造错误此前未命中分类正则，被兜底压成 500；这些都属于 4xx 客户端请求错误。
    if (/comments are disabled|Expected |Not enough parameters|missing parameter|parameter count|unterminated/i.test(msg)) {
      return { status: 400, message: msg };
    }
    return { status: 500, message: msg };
  }

  async handle(req, res) {
    const url = new URL(req.url, 'http://x');
    const reqOrigin = req.headers.origin;
    // A23-S9-01：路由归一化——去掉尾部斜杠并统一小写，尾斜杠/大小写变体与规范端点同口径。
    const route = url.pathname.replace(/\/+$/, '') || '/';
    const routeLower = route.toLowerCase();
    // A22-S15-03：ACAO 只回写显式配置的白名单来源；未配置时不回显请求 Origin。
    let corsOrigin = this.allowOrigin || null;
    const send = (code, obj) => {
      const body = JSON.stringify(obj);
      const headers = {
        'Content-Type': JSON_CONTENT_TYPE,
        // A22-S9-02：库/表清单与查询结果随磁盘实时变化，显式禁止浏览器/代理启发式缓存。
        'Cache-Control': 'no-store',
        // A22-S9-13：禁止浏览器按内容嗅探改变响应解释方式。
        'X-Content-Type-Options': 'nosniff',
      };
      if (corsOrigin) {
        headers['Access-Control-Allow-Origin'] = corsOrigin;
        headers['Vary'] = 'Origin';
      }
      res.writeHead(code, headers);
      res.end(body);
    };
    // A22-S9-01：405 等非 send() 路径复用同一套 CORS 头集合，避免跨域页面读不到
    // 方法不匹配的错误体。
    const corsHeaders = (extra) => {
      const headers = Object.assign({
        'Content-Type': 'application/json',
        'X-Content-Type-Options': 'nosniff',
      }, extra || {});
      if (corsOrigin) {
        headers['Access-Control-Allow-Origin'] = corsOrigin;
        headers['Vary'] = 'Origin';
      }
      return headers;
    };

    try {
      // A20-S9-13：OPTIONS 预检按端点生成允许方法；非 /api 路径（如 /health）也给出明确 204。
      if (req.method === 'OPTIONS') {
        const h = {};
        if (corsOrigin) {
          h['Access-Control-Allow-Origin'] = corsOrigin;
          h['Vary'] = 'Origin';
        }
        h['Access-Control-Allow-Methods'] = this._optionsMethods(routeLower).join(',');
        h['Access-Control-Allow-Headers'] = 'Authorization,Content-Type';
        res.writeHead(204, h);
        return res.end();
      }
      if (routeLower === '/' && req.method === 'GET') {
        // A22-S15-02：控制台 SPA HTML 与 /api/* 走同一道鉴权闸；令牌开启时匿名请求
        // 不再整页下发，先回 401，由前端令牌输入条完成认证后再加载页面。
        const denyMsg = this._authDenial(req);
        if (denyMsg) return this._sendUnauthorized(res, corsOrigin, denyMsg);
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'X-Content-Type-Options': 'nosniff',
        });
        return res.end(PAGE);
      }
      // 探活端点：容器/进程编排与内置客户端轮询 GET /health，必须无需认证返回 200 + 明确 JSON。
      if (routeLower === '/health') {
        if (req.method !== 'GET') {
          res.writeHead(405, corsHeaders({ 'Allow': 'GET' }));
          return res.end(JSON.stringify({ ok: false, error: 'method not allowed' }));
        }
        return send(200, { ok: true, status: 'up', service: 'jsql-neo' });
      }
      // API 鉴权：口径与根路径控制台页面一致（_authDenial）。
      // 显式 noAuth: true 整体关闭鉴权；未配置 token 时回环同源页面放行；
      // 配置了 token 时按 Bearer 令牌校验。
      if (routeLower.startsWith('/api/')) {
        const deny = (msg) => {
          // 显式配置了 CORS（allowOrigin）时，401 也要带 ACAO，
          // 否则浏览器会把认证失败误判为 CORS 拦截，无法区分两者。
          const headers = { 'Content-Type': JSON_CONTENT_TYPE };
          // A20-S9-08：401 必须带 WWW-Authenticate 质询头，告知客户端认证方案。
          headers['WWW-Authenticate'] = 'Bearer realm="jsql-neo"';
          if (corsOrigin) {
            headers['Access-Control-Allow-Origin'] = corsOrigin;
            headers['Vary'] = 'Origin';
          }
          res.writeHead(401, headers);
          res.end(JSON.stringify({ ok: false, error: msg }));
        };
        // A23-S9-04：按客户端地址累计失败次数，达阈值后临时锁定，避免令牌被在线暴力枚举。
        const authKey = (req.socket && req.socket.remoteAddress) || 'unknown';
        if (this.authToken && typeof this.authToken === 'string' && !this.noAuth) {
          let locked = this._authFails.get(authKey);
          if (locked && locked.lockedUntil > 0 && locked.lockedUntil <= Date.now()) {
            this._authFails.delete(authKey);
            locked = null;
          }
          if (locked && locked.lockedUntil > Date.now()) {
            const waitSec = Math.ceil((locked.lockedUntil - Date.now()) / 1000);
            const headers = { 'Content-Type': JSON_CONTENT_TYPE, 'Retry-After': String(waitSec) };
            if (corsOrigin) {
              headers['Access-Control-Allow-Origin'] = corsOrigin;
              headers['Vary'] = 'Origin';
            }
            res.writeHead(429, headers);
            return res.end(JSON.stringify({ ok: false, error: 'too many unauthorized attempts; temporarily locked' }));
          }
        }
        // A22-S15-04：noAuth:true 整体关闭鉴权，优先于 authToken；
        // 鉴权口径与根路径控制台页面（_authDenial）保持一致。
        const denyMsg = this._authDenial(req);
        if (denyMsg) {
          if (this.authToken && !this.noAuth && denyMsg === 'unauthorized') {
            const rec = this._authFails.get(authKey) || { fails: 0, lockedUntil: 0 };
            rec.fails += 1;
            if (rec.fails >= this.maxAuthFails) rec.lockedUntil = Date.now() + this.authLockoutMs;
            this._authFails.set(authKey, rec);
          }
          return deny(denyMsg);
        }
        if (this.authToken && !this.noAuth) this._authFails.delete(authKey);
      }
      // A20-S9-03：路径已命中但方法不匹配 → 405 + Allow 头；404 仅用于路径不存在。
      const allow = this._allowedMethods(routeLower);
      if (allow && !allow.includes(req.method)) {
        res.writeHead(405, corsHeaders({ 'Allow': allow.join(',') }));
        return res.end(JSON.stringify({ ok: false, error: 'method not allowed' }));
      }
      if (routeLower === '/api/databases') {
        // A21-S9-10：与 /api/tables 一致返回包裹对象信封 {databases:[...]}。
        return send(200, { databases: this.listDatabases() });
      }
      if (routeLower === '/api/tables') {
        // A22-S9-05：受控删除端点。客户端 dropTable() 走这里直接调用引擎的 dropTable，
        // 不经 /api/query 的语句文本守卫；认证、readonly 与其它写路径同一套口径。
        if (req.method === 'DELETE') {
          const delDbName = url.searchParams.get('db');
          const delTable = url.searchParams.get('table') || url.searchParams.get('name');
          if (typeof delDbName !== 'string' || !delDbName) return send(400, { ok: false, error: 'db is required' });
          if (typeof delTable !== 'string' || !delTable) return send(400, { ok: false, error: 'table is required' });
          if (this.readonly) return send(403, { ok: false, error: 'readonly mode: write statements are not allowed' });
          let delDb;
          try { delDb = await this.db(delDbName); }
          catch (e) { return send(404, { ok: false, error: String(e.message || e) }); }
          try {
            await delDb.dropTable(delTable);
            return send(200, { ok: true, type: 'dropTable', table: delTable, affected: 0 });
          } catch (e) {
            const classified = this._classifySqlError(e);
            return send(classified.status, { ok: false, error: classified.message });
          }
        }
        // #366：缺参/非法库名此前一路抛到外层变 500，客户端分不清「请求错了」和「服务坏了」。
        const dbName = url.searchParams.get('db');
        if (typeof dbName !== 'string' || !dbName) return send(400, { ok: false, error: 'db is required' });
        let db;
        try { db = await this.db(dbName); } catch (e) {
          // A23-S9-15：非法库名（字符集/引号/空格/空字节）回 400；合法名但不存在才回 404。
          const status = (e && e.code === 'INVALID_DB_NAME') ? 400 : 404;
          return send(status, { ok: false, error: String(e.message || e) });
        }
        return send(200, { tables: this.tableList(db) });
      }
      if (routeLower === '/api/query') {
        // A20-S9-07：非 JSON Content-Type 不接受（缺省 Content-Type 兼容既有调用方）。
        // A22-S9-04：按 RFC 9110 精确匹配 media type（剥离 `; charset=` 等参数后比较），
        // 不再用子串正则，避免 application/json-patch+json / application/jsonp 被误放行、
        // 而 text/json / application/x-json 被误拒。
        const ct = String(req.headers['content-type'] || '').toLowerCase();
        if (ct) {
          const media = ct.split(';')[0].trim();
          if (media !== 'application/json') {
            req.resume();
            return send(415, { ok: false, error: 'unsupported Content-Type: application/json required' });
          }
        }
        // #488：先按 Content-Length 预检，超限直接 413，不让整包进内存
        const declared = Number(req.headers['content-length']);
        if (Number.isFinite(declared) && declared > this.maxBody) {
          req.resume(); // 丢弃剩余请求体，不做整包缓存
          return send(413, { ok: false, error: 'payload too large' });
        }
        const read = await readQueryBody(req, this.maxBody);
        // A21-S9-15：传输中断/套接字错误与体积超限分开归类——413 只留给包体超限，
        // 读取失败（aborted/error）归 400 传输错误，不再复用 413 "payload too large"。
        if (read.tooLarge) {
          req.resume(); // 丢弃剩余请求体，不做整包缓存
          return send(413, { ok: false, error: 'payload too large' });
        }
        if (read.error) {
          req.resume();
          return send(400, { ok: false, error: 'request body interrupted or unreadable' });
        }
        const body = read.body || '';
        let parsed;
        // #364：请求体不是合法 JSON 属于客户端错误，必须是 400 而不是落到外层 catch 的 500。
        try { parsed = JSON.parse(body || '{}'); } catch (e) { return send(400, { ok: false, error: 'invalid JSON body' }); }
        // A20-S9-06：请求体必须是对象；db/sql 必须是字符串，类型混淆在入口统一回 400。
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return send(400, { ok: false, error: 'request body must be a JSON object with db and sql' });
        }
        const dbName = parsed.db;
        const sql = parsed.sql;
        if (typeof dbName !== 'string' || typeof sql !== 'string' || !dbName || !sql.trim()) {
          return send(400, { ok: false, error: 'db and sql are required' });
        }
        // A21-S9-11：请求体支持可选 params/values（数组或对象），绑定到 SQL 中的 ? 占位符。
        let params = parsed.params !== undefined ? parsed.params : parsed.values;
        if (params != null && typeof params !== 'object') params = undefined;
        // A20-S9-04：只读模式拒绝写语句。
        if (this.readonly && this._isWriteStatement(sql)) {
          return send(403, { ok: false, error: 'readonly mode: write statements are not allowed' });
        }
        // 未知/非法库名属于客户端请求错误：非法名回 400，合法名但不存在回 404，不能落到外层 500。
        let db;
        try { db = await this.db(dbName); }
        catch (e) {
          const status = (e && e.code === 'INVALID_DB_NAME') ? 400 : 404;
          return send(status, { ok: false, error: String(e.message || e) });
        }
        // A23-S9-05：白名单内的执行选项显式透传给 executeSQL；不再静默丢弃策略/方言开关。
        const QUERY_OPTION_KEYS = ['allowWrites', 'safety', 'dialect', 'allowComments',
          'allowStacked', 'maxStatements', 'maxSqlLength'];
        const queryOpts = {};
        for (const k of QUERY_OPTION_KEYS) {
          if (parsed[k] !== undefined) queryOpts[k] = parsed[k];
        }
        const t0 = Date.now();
        try {
          // 无占位符参数时不传第三参：避免空对象触发 applyParams 把 SQL 中的注释剥离，
          // 导致引擎的注释禁用策略检查被绕过。
          const opts3 = Object.assign({}, queryOpts, params ? { params } : null);
          const res2 = Object.keys(opts3).length
            ? await executeSQL(db, sql, opts3)
            : await executeSQL(db, sql);
          const ms = Date.now() - t0;
          const out = { ok: true, ms };
          if (res2 && res2.rows) {
            out.columns = res2.columns;
            out.rows = res2.rows;
            out.rowCount = res2.rows.length;
            // A20-S9-09：透传列类型 / 语句类型，供 REST 客户端做类型映射。
            if (res2.columnTypes) out.columnTypes = res2.columnTypes;
            if (res2.type) out.type = res2.type;
            if (res2.command) out.command = res2.command;
          } else if (res2 && res2.affectedRows !== undefined) {
            out.affected = res2.affectedRows;
            // A20-S9-09：回填自增主键 id。
            if (res2.insertId !== undefined) out.insertId = res2.insertId;
            if (res2.ids !== undefined) out.ids = res2.ids;
            if (res2.type) out.type = res2.type;
            if (res2.command) out.command = res2.command;
          } else {
            out.rowCount = 0;
            if (res2 && res2.type) out.type = res2.type;
          }
          // A22-S9-12：透传引擎已产出的 raw（对象形态行）、warnings、durationMs，
          // 避免 REST 消费方拿不到引擎同份结果信息。
          for (const k of ['raw', 'warnings', 'durationMs']) {
            if (res2 && res2[k] !== undefined) out[k] = res2[k];
          }
          return send(200, out);
        } catch (e) {
          // A20-S9-02 / S9-10：客户端请求错误映射 4xx，仅服务端内部异常回 500。
          const classified = this._classifySqlError(e);
          return send(classified.status, { ok: false, error: classified.message });
        }
      }
      return send(404, { ok: false, error: 'not found' });
    } catch (e) {
      return send(500, { ok: false, error: String(e.message || e) });
    }
  }

  start() {
    return new Promise((resolve, reject) => {
      this.server = http.createServer((req, res) => this.handle(req, res).catch(e => {
        try { res.writeHead(500, { 'Content-Type': JSON_CONTENT_TYPE }); res.end(JSON.stringify({ ok: false, error: String(e.message || e) })); } catch (_) {}
      }));
      this.server.on('error', reject);
      this.server.listen(this.port, this.host, () => resolve(this.server.address().port));
    });
  }

  stop() {
    return new Promise(async resolve => {
      // audit17 U7-06：db.stop() 是异步的（内部保存并 _releaseLock），必须全部 await，
      // 否则 CLI 随后的 process.exit(0) 会抢跑，数据目录残留 *.lock。
      const stops = [];
      for (const db of this.cache.values()) {
        try { stops.push(Promise.resolve(db.stop())); } catch (_) { /* ignore */ }
      }
      this.cache.clear();
      await Promise.allSettled(stops);
      if (this.server) this.server.close(() => resolve());
      else resolve();
    });
  }
}

module.exports = { WebUI };
