// © Vexify 2026 All Rights Reserved.
// jsql server start/stop/status — 后台常驻服务控制（对标 `net mysql80 start`）。
// 状态文件放在 ~/.jsql/ 下：server.pid / server.log / server.json（保存启动配置）。

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const STATE_DIR = path.join(os.homedir(), '.jsql');
const PID_FILE = path.join(STATE_DIR, 'server.pid');
const LOG_FILE = path.join(STATE_DIR, 'server.log');
const CONF_FILE = path.join(STATE_DIR, 'server.json');

function ensureStateDir() {
  let st;
  try {
    st = fs.lstatSync(STATE_DIR);
  } catch (e) {
    if (e && e.code === 'ENOENT') {
      fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
      return;
    }
    throw e;
  }
  // A23-S8-15：状态目录路径被普通文件占用时，不要把裸 EEXIST/mkdir 透出给用户，
  // 翻译成人读路径错误（对照 exportToFile 对父级为文件的错误翻译口径）。
  if (!st.isDirectory()) {
    throw new Error(`状态目录 ${STATE_DIR} 已存在但不是目录（请移除该普通文件后重试，或将 HOME 指向其他位置）`);
  }
}

// #537：PID 文件同时保存启动令牌。仅凭数字 PID 判活会在 PID 被复用后
// 误把无关进程当成 jsql server 并 SIGTERM。
function readPidInfo() {
  try {
    const raw = fs.readFileSync(PID_FILE, 'utf8').trim();
    let pid = null, token = null;
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        pid = parsed.pid;
        if (typeof parsed.token === 'string' && parsed.token) token = parsed.token;
      } else {
        pid = parseInt(raw, 10);
      }
    } catch (_) {
      pid = parseInt(raw, 10);
    }
    if (!Number.isInteger(pid) || pid <= 0) return null;
    return { pid, token };
  } catch (e) {
    return null;
  }
}

function readPid() {
  const info = readPidInfo();
  return info ? info.pid : null;
}

function isAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

// 令牌通过环境变量注入子进程；/proc/<pid>/environ 反映进程启动时的环境。
function hasIdentity(pid, token) {
  if (!token) return false; // 旧格式 PID 文件无法校验身份，保守视为非本服务
  const marker = 'JSQL_SERVER_TOKEN=' + token;
  try {
    return fs.readFileSync('/proc/' + pid + '/environ', 'utf8').split('\0').includes(marker);
  } catch (e) {
    // 非 Linux 环境退而校验命令行是否指向本服务的启动入口
    try {
      const { execFileSync } = require('child_process');
      const cmd = execFileSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8' });
      return cmd.includes(path.join(__dirname, 'jsql-server'));
    } catch (_) { return false; }
  }
}

function isOurServer(info) {
  return !!(info && isAlive(info.pid) && hasIdentity(info.pid, info.token));
}

function isPortOpen(port, host) {
  return new Promise(resolve => {
    const net = require('net');
    const sock = net.connect({ port, host: host || '127.0.0.1' });
    sock.once('connect', () => { sock.destroy(); resolve(true); });
    sock.once('error', () => resolve(false));
    setTimeout(() => { sock.destroy(); resolve(false); }, 800);
  });
}

function parseAuthSpecs(list) {
  const auth = {};
  for (const spec of list) {
    const idx = spec.indexOf(':');
    if (idx <= 0) {
      auth[spec] = '';
      continue;
    }
    const user = spec.slice(0, idx);
    const rest = spec.slice(idx + 1);
    const idx2 = rest.indexOf(':');
    const password = idx2 === -1 ? rest : rest.slice(0, idx2);
    const dbPart = idx2 === -1 ? '' : rest.slice(idx2 + 1);
    const dbs = dbPart
      ? dbPart.split(',').map(s => s.trim()).filter(Boolean)
      : null;
    auth[user] = dbs ? { password, databases: dbs } : password;
  }
  return auth;
}

// A20-S8-05：把子进程日志里的裸 listen errno 翻译成面向用户的可读提示，
// 与 serve/ui/redis 前台路径的 formatListenError 口径一致。
function friendlyListenError(message, port) {
  if (/EADDRINUSE/.test(message)) {
    return `--port 端口 ${port} 已被占用（EADDRINUSE）。请换一个空闲端口，或传 --port 0 让系统分配临时端口。`;
  }
  if (/EACCES/.test(message)) {
    return `--port 端口 ${port} 无监听权限（EACCES）。请换一个大于 1024 的空闲端口。`;
  }
  return message;
}

async function start(opts = {}) {
  ensureStateDir();
  const existing = readPidInfo();
  if (isOurServer(existing)) {
    // A23-S8-02：回显现有实例正在监听的 host:port，并说明本次 --port/--host/--data-dir
    // 等启动参数因已有实例而不生效，避免编排脚本误以为新端口已绑定。
    let existingCfg = {};
    try { existingCfg = JSON.parse(fs.readFileSync(CONF_FILE, 'utf8')); } catch (_) { /* 配置缺失/损坏时只给 pid */ }
    const host = existingCfg.host || '127.0.0.1';
    const port = existingCfg.port != null ? existingCfg.port : 3306;
    return `jsql server is already running (pid ${existing.pid}, ${host}:${port}). ` +
      '已有实例在运行，本次 --port/--host/--data-dir 等参数未生效；如需更换请先 `server stop`。';
  }

  // A20-S8-07：--config 指向缺失/不可读文件必须报错，不能静默回落默认配置。
  if (opts.config !== undefined && !fs.existsSync(opts.config)) {
    throw new Error(`config file not found: ${opts.config} (check --config path)`);
  }
  const configPath = opts.config || CONF_FILE;
  let cfg = { port: 3306, host: '127.0.0.1' };
  if (fs.existsSync(configPath)) {
    // B1: 配置损坏不能静默回退到默认值，否则可能连错端口/地址；与直连 bin/jsql-server 口径一致，直接报错退出。
    try { cfg = Object.assign(cfg, JSON.parse(fs.readFileSync(configPath, 'utf8'))); }
    catch (e) { throw new Error(`config file ${configPath} 不是有效 JSON: ${e.message}（修复语法后重试，或去掉 --config 走默认配置）`); }
  }
  // S8-02：--no-auth（免认证闸门）与 --auth（凭据闸门）互斥，不能同时落盘。
  if (opts.noAuth && opts.auth) {
    throw new Error('--no-auth 与 --auth 不能同时指定：免认证与凭据闸门互斥。');
  }
  if (opts.port != null) cfg.port = opts.port;
  if (opts.host != null) cfg.host = opts.host;
  // A23-S8-01：server.json 是一次性启动配置，不是跨实例持久凭据。本次未显式传入
  // --data-dir 时复位为内存库；未传 --auth（且非 --no-auth）时清掉上一次残留的
  // 认证信息，裸 `server start` 不应沿用旧实例的 auth/dataDir。显式 --config 文件
  // 是本次启动由用户提供的来源，其自带 auth 不被清除。
  const persistedState = opts.config === undefined;
  if (opts.dataDir != null) cfg.dataDir = path.resolve(opts.dataDir);
  else if (persistedState) delete cfg.dataDir;
  if (opts.noAuth) {
    cfg.noAuth = true;
    delete cfg.auth;
    delete cfg.user;
    delete cfg.password;
  } else {
    cfg.noAuth = false;
    if (opts.auth) {
      cfg.auth = parseAuthSpecs(Array.isArray(opts.auth) ? opts.auth : [opts.auth]);
    } else if (persistedState) {
      delete cfg.auth;
      delete cfg.user;
      delete cfg.password;
    }
  }
    if (opts.auth) cfg.auth = parseAuthSpecs(Array.isArray(opts.auth) ? opts.auth : [opts.auth]);
    // S8-12：落盘前先保留既有配置文本；启动失败时回滚本次写出的 server.json，避免陈旧配置残留。
    let priorConfig = null;
    if (fs.existsSync(CONF_FILE)) {
      try { priorConfig = fs.readFileSync(CONF_FILE, 'utf8'); } catch (_) { priorConfig = null; }
    }
  fs.writeFileSync(CONF_FILE, JSON.stringify(cfg, null, 2), 'utf8');
  // A21-S15-01：配置文件含明文认证口令，收紧为属主独占（0600），不继承 umask 的 0644。
  try { fs.chmodSync(CONF_FILE, 0o600); } catch (_) {}

  const entry = path.join(__dirname, 'jsql-server');
  const logFd = fs.openSync(LOG_FILE, 'a');
  const token = crypto.randomBytes(16).toString('hex'); // #537：进程身份令牌
  // 就绪信号：子进程只有真正 bind 成功后才写 ready 文件。仅探测端口连通会把
  // 已有占用方误判成启动成功（子进程随即 EADDRINUSE 退出、PID 文件残留）。
  const readyFile = path.join(STATE_DIR, `server.ready.${process.pid}.${Date.now()}.tmp`);
  try { fs.unlinkSync(readyFile); } catch (_) {}
  let childExited = false;
  const child = spawn(process.execPath, [entry, '--config', CONF_FILE], {
    detached: true,
    stdio: ['ignore', logFd, logFd],
    env: Object.assign({}, process.env, {
      JSQL_SERVER_MAIN: '1', JSQL_SERVER_TOKEN: token, JSQL_READY_FILE: readyFile,
    }),
  });
  child.once('exit', () => { childExited = true; child.__exited = true; });
  child.once('error', err => {
    try { fs.closeSync(logFd); } catch (_) {}
    childExited = true;
  });
  child.unref();

  fs.writeFileSync(PID_FILE, JSON.stringify({ pid: child.pid, token }), 'utf8');
  // A21-S15-01：PID 文件含进程身份令牌，收紧为属主独占（0600）。
  try { fs.chmodSync(PID_FILE, 0o600); } catch (_) {}

  const ready = await waitReady(cfg.port, cfg.host, 5000, child, readyFile);
  try { fs.unlinkSync(readyFile); } catch (_) {}
  if (!ready) {
    if (isAlive(child.pid) && !childExited) {
      try { process.kill(child.pid, 'SIGTERM'); } catch (e) {}
      const killDeadline = Date.now() + 1000;
      while (Date.now() < killDeadline && isAlive(child.pid)) {
        await new Promise(r => setTimeout(r, 50));
      }
    }
    // 只有 PID 文件仍指向本次拉起的子进程时才清理，避免误删后来成功启动的实例。
    const cur = readPidInfo();
    if (cur && cur.pid === child.pid) {
      try { fs.unlinkSync(PID_FILE); } catch (_) {}
    }
    // S8-12：回滚本次启动写出的 server.json：有旧配置则还原，无旧配置则删除，不留陈旧端口/认证口径。
    try {
      if (priorConfig !== null) fs.writeFileSync(CONF_FILE, priorConfig, 'utf8');
      else fs.unlinkSync(CONF_FILE);
    } catch (_) {}
    let hint = '';
    try {
      const lines = fs.readFileSync(LOG_FILE, 'utf8').trim().split(/\r?\n/).filter(Boolean);
      if (lines.length) hint = ': ' + friendlyListenError(lines[lines.length - 1], cfg.port);
    } catch (_) {}
    throw new Error(`server failed to start${hint} (see ${LOG_FILE})`);
  }
  return `jsql server started (pid ${child.pid}, ${cfg.host}:${cfg.port}, dataDir: ${cfg.dataDir || 'in-memory'}). Log: ${LOG_FILE}`;
}

function waitReady(port, host, timeoutMs, child, readyFile) {
  const deadline = Date.now() + timeoutMs;
  return new Promise(resolve => {
    const tick = async () => {
      // 1) 子进程若已退出（端口占用/配置错误），立即失败，不把占用方的端口当就绪。
      if (child) {
        if (child.__exited) return resolve(false);
        let exited = false;
        try { process.kill(child.pid, 0); } catch (e) { exited = e.code === 'ESRCH'; }
        if (exited) return resolve(false);
      }
      // 2) 只认子进程自己写出的 ready 文件（验证 PID 身份）。
      if (readyFile) {
        try {
          if (fs.existsSync(readyFile)) {
            const parsed = JSON.parse(fs.readFileSync(readyFile, 'utf8'));
            if (parsed && parsed.pid === (child && child.pid)) return resolve(true);
          }
        } catch (_) { /* 写入中途/半写，下一轮重试 */ }
      } else if (await isPortOpen(port, host)) {
        return resolve(true);
      }
      if (Date.now() > deadline) return resolve(false);
      setTimeout(tick, 100);
    };
    tick();
  });
}

async function stop(opts = {}) {
  const info = readPidInfo();
  if (!isOurServer(info)) {
    // #537：PID 复用或旧格式文件都不能作为发信号依据，只清理陈旧文件
    try { fs.unlinkSync(PID_FILE); } catch (_) {}
    return 'jsql server is not running.';
  }
  const pid = info.pid;
  try {
    process.kill(pid, 'SIGTERM');
  } catch (e) {
    throw new Error(`failed to stop server (pid ${pid}): ${e.message}`);
  }
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (!isAlive(pid)) break;
    await new Promise(r => setTimeout(r, 150));
  }
  if (isAlive(pid)) {
    try { process.kill(pid, 'SIGKILL'); } catch (e) {}
  }
  fs.unlinkSync(PID_FILE);
  return `jsql server stopped (pid ${pid}).`;
}

async function status(opts = {}) {
  const info = readPidInfo();
  if (!isOurServer(info)) {
    // A22-S8-03：与 stop 口径一致——判定为陈旧/非本进程/已死后回收 PID 文件，
    // 避免孤儿状态文件残留到下一次 start/stop 才被清理。
    try { fs.unlinkSync(PID_FILE); } catch (_) {}
    return 'jsql server is not running.';
  }
  const pid = info.pid;
  let cfg = {};
  try { cfg = JSON.parse(fs.readFileSync(CONF_FILE, 'utf8')); }
  catch (e) { console.warn(`[jsql] Warning: cannot parse config ${CONF_FILE}: ${e.message}; using defaults.`); }
  const rawPort = (opts.port != null ? opts.port : cfg.port);
  const port = Number(rawPort);
  const host = (opts.host != null ? opts.host : cfg.host) || '127.0.0.1';
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    return `jsql server config invalid: port '${rawPort}' is not a valid 0–65535 integer.`;
  }
  const up = await isPortOpen(port, host);
  const lines = [
    `jsql server is running (pid ${pid}).`,
    `  ${host}:${port} ${up ? 'listening' : 'NOT responding'}`,
    `  dataDir: ${cfg.dataDir || 'in-memory'}`,
    `  log: ${LOG_FILE}`,
  ];
  if (cfg.auth) lines.push(`  users: ${Object.keys(cfg.auth).join(', ')}`);
  return lines.join('\n');
}

module.exports = { serverControl: { start, stop, status }, parseAuthSpecs, STATE_DIR, PID_FILE, LOG_FILE, CONF_FILE };
