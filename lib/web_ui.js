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
  dbs = await q('/api/databases');
  if (!Array.isArray(dbs)) { dbs = []; return; }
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
    this.echoOrigin = !opts.allowOrigin && !!this.authToken;
    this.maxBody = opts.maxBody || MAX_QUERY_BODY; // #488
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
    const dir = path.resolve(root, name);
    if (!this._withinRoot(root, dir)) throw invalid();
    let dirStat = null;
    try { dirStat = fs.statSync(dir); } catch (_) { /* 目录尚未落盘 */ }
    if (dirStat && dirStat.isDirectory()) return { kind: 'dir', path: dir };
    const file = path.resolve(root, name + '.json');
    if (!this._withinRoot(root, file)) throw invalid();
    if (fs.existsSync(file)) return { kind: 'file', path: file };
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
    if (!fs.existsSync(this.dataDir)) return [];
    const out = [];
    for (const f of fs.readdirSync(this.dataDir)) {
      if (f.endsWith('.lock')) continue;
      // 排除 Redis 快照与内部临时文件；它们不是 SQL 库，不应出现在库清单里。
      if (SNAPSHOT_NAMES.has(f)) continue;
      const p = path.join(this.dataDir, f);
      let st;
      try { st = fs.statSync(p); } catch (_) { continue; }
      if (st.isFile() && f.endsWith('.json')) {
        try {
          // #365：旧实现只看前 4KB 并用引号数估算表数，schema 头不在前 4KB 或
          // 有嵌套定义时结果完全失真（实测单表被报成 5 张）。改为完整解析并取 __schema__ 的键数。
          const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
          const schema = parsed && parsed.__schema__ && typeof parsed.__schema__ === 'object' ? parsed.__schema__ : {};
          out.push({ name: f.slice(0, -5), tables: Object.keys(schema).length });
        } catch (_) { out.push({ name: f.slice(0, -5), tables: 0 }); }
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
      case '/api/tables': return ['GET'];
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
  _isWriteStatement(sql) {
    return /^\s*(CREATE|INSERT|UPDATE|DELETE|DROP|ALTER|TRUNCATE|REPLACE)\b/i.test(sql);
  }

  // A20-S9-02 / S9-10：引擎抛来的错误按性质映射 4xx（客户端构造错误）或 500（内部异常）；
  // 策略拦截对外脱敏，不暴露内部构造选项名。
  _classifySqlError(e) {
    const msg = String((e && e.message) || e);
    if (/blocked by security policy|stacked statements|maxStatements|allowStacked/i.test(msg)) {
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
    return { status: 500, message: msg };
  }

  async handle(req, res) {
    const url = new URL(req.url, 'http://x');
    const reqOrigin = req.headers.origin;
    // A23-S9-01：路由归一化——去掉尾部斜杠并统一小写，尾斜杠/大小写变体与规范端点同口径。
    const route = url.pathname.replace(/\/+$/, '') || '/';
    const routeLower = route.toLowerCase();
    let corsOrigin = null;
    if (this.allowOrigin) corsOrigin = this.allowOrigin;
    else if (this.echoOrigin && reqOrigin) corsOrigin = reqOrigin;
    const send = (code, obj) => {
      const body = JSON.stringify(obj);
      const headers = { 'Content-Type': JSON_CONTENT_TYPE };
      if (corsOrigin) {
        headers['Access-Control-Allow-Origin'] = corsOrigin;
        headers['Vary'] = 'Origin';
      }
      res.writeHead(code, headers);
      res.end(body);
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
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end(PAGE);
      }
      // 探活端点：容器/进程编排与内置客户端轮询 GET /health，必须无需认证返回 200 + 明确 JSON。
      if (routeLower === '/health') {
        if (req.method !== 'GET') {
          res.writeHead(405, { 'Content-Type': JSON_CONTENT_TYPE, 'Allow': 'GET' });
          return res.end(JSON.stringify({ ok: false, error: 'method not allowed' }));
        }
        return send(200, { ok: true, status: 'up', service: 'jsql-neo', uptime: Math.round(process.uptime()) });
      }
      // API 认证：必须设置 authToken（从环境变量或构造选项）。
      // 仅当显式 noAuth: true 时允许无认证访问（仅本地开发用）；
      // 未配置 token 时，监听回环地址的同源页面请求同样放行（本地开发默认体验）。
      if (routeLower.startsWith('/api/')) {
        const deny = (msg) => {
          // 显式配置了 CORS（allowOrigin / echoOrigin）时，401 也要带 ACAO，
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
        if (!this.noAuth && !this.authToken && !this._isLoopbackSameOrigin(reqOrigin)) {
          return deny('API auth not configured');
        }
        if (this.authToken && typeof this.authToken === 'string') {
          // A23-S9-04：按客户端地址累计失败次数，达阈值后临时锁定，避免令牌被在线暴力枚举。
          const authKey = (req.socket && req.socket.remoteAddress) || 'unknown';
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
          // A20-S9-05：RFC 7235 方案名不区分大小写；裸 token（无方案前缀）视为非法。
          const provided = String(req.headers.authorization || '').trim();
          const m = /^(\S+)\s+(.+)$/.exec(provided);
          const scheme = m ? m[1].toLowerCase() : '';
          const token = scheme === 'bearer' ? m[2].trim() : '';
          // B3: 时序安全比较，避免因字符串前缀逐字符比较产生的侧信道
          const a = Buffer.from(token);
          const b = Buffer.from(this.authToken);
          if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
            const rec = locked || { fails: 0, lockedUntil: 0 };
            rec.fails += 1;
            if (rec.fails >= this.maxAuthFails) rec.lockedUntil = Date.now() + this.authLockoutMs;
            this._authFails.set(authKey, rec);
            return deny('unauthorized');
          }
          // 认证成功：清空该地址的失败计数。
          this._authFails.delete(authKey);
        }
      }
      // A20-S9-03：路径已命中但方法不匹配 → 405 + Allow 头；404 仅用于路径不存在。
      const allow = this._allowedMethods(routeLower);
      if (allow && !allow.includes(req.method)) {
        res.writeHead(405, { 'Content-Type': JSON_CONTENT_TYPE, 'Allow': allow.join(',') });
        return res.end(JSON.stringify({ ok: false, error: 'method not allowed' }));
      }
      if (routeLower === '/api/databases') {
        return send(200, this.listDatabases());
      }
      if (routeLower === '/api/tables') {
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
        const ct = String(req.headers['content-type'] || '').toLowerCase();
        if (ct && !/application\/json/.test(ct)) {
          req.resume();
          return send(415, { ok: false, error: 'unsupported Content-Type: application/json required' });
        }
        // #488：先按 Content-Length 预检，超限直接 413，不让整包进内存
        const declared = Number(req.headers['content-length']);
        if (Number.isFinite(declared) && declared > this.maxBody) {
          req.resume(); // 丢弃剩余请求体，不做整包缓存
          return send(413, { ok: false, error: 'payload too large' });
        }
        const read = await readQueryBody(req, this.maxBody);
        if (read.tooLarge || read.error) {
          req.resume(); // 丢弃剩余请求体，不做整包缓存
          return send(413, { ok: false, error: 'payload too large' });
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
          const res2 = await executeSQL(db, sql, queryOpts);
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
