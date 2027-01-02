/*
 * audit23 S15 切片回归测试 —— 已接受条目（A23-S15-01,02,03,05,06,07,08,09,10,11,12,13,14,15）。
 *
 * 运行：node test/audit23-s15.test.js
 * 只用 Node 内置模块 + 仓库自身代码；不依赖 NODE_PATH / 外部驱动。
 * 01 条 PG 只读守卫用裸 PG 协议（cleartext 认证）直连 createPgServer，不依赖 pg 驱动。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const net = require('net');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');

let passed = 0;
let failed = 0;
const pending = [];

function t(name, fn) {
  pending.push((async () => {
    try {
      await fn();
      passed++;
      console.log(`ok - ${name}`);
    } catch (e) {
      failed++;
      console.error(`not ok - ${name}\n  ${(e && e.message) || e}`);
    }
  })());
}

function read(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

// ---------------------------------------------------------------------------
// 裸 PG 协议辅助（cleartext 认证；无需 pg 驱动）
// ---------------------------------------------------------------------------
function pgFrame(type, payload) {
  const len = 4 + payload.length;
  const h = Buffer.alloc(5);
  h[0] = type;
  h.writeInt32BE(len, 1);
  return Buffer.concat([h, payload]);
}

function pgStartupMessage(user, db) {
  const version = Buffer.alloc(4);
  version.writeInt32BE(196608, 0);
  const params = Buffer.from(`user\0${user}\0database\0${db}\0\0`);
  const body = Buffer.concat([version, params]);
  const len = Buffer.alloc(4);
  len.writeInt32BE(body.length + 4);
  return Buffer.concat([len, body]);
}

function parseFrames(buf) {
  const frames = [];
  let off = 0;
  while (off + 5 <= buf.length) {
    const type = buf[off];
    const len = buf.readInt32BE(off + 1);
    if (len < 4 || off + 1 + len > buf.length) break;
    frames.push({ type, payload: buf.slice(off + 5, off + 1 + len) });
    off += 1 + len;
  }
  return frames;
}

function pgErrState(payload) {
  let off = 0;
  while (off < payload.length) {
    const code = String.fromCharCode(payload[off]);
    off++;
    const nul = payload.indexOf(0, off);
    if (nul < 0) break;
    const val = payload.slice(off, nul).toString();
    if (code === 'C') return val;
    off = nul + 1;
  }
  return null;
}

function wait(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function pgOpenSession(srv, user, password, db) {
  const sock = net.connect(srv.address.port, '127.0.0.1');
  const chunks = [];
  await new Promise((resolve, reject) => {
    sock.once('error', reject);
    sock.on('connect', () => { sock.write(pgStartupMessage(user, db)); });
    sock.on('data', (d) => chunks.push(d));
    wait(150).then(resolve);
  });
  // 认证阶段：cleartext 口令请求（R, code 3）→ 回送口令
  const frames0 = parseFrames(Buffer.concat(chunks));
  const authR = frames0.find((f) => f.type === 0x52);
  if (authR) {
    const code = authR.payload.readInt32BE(0);
    if (code === 3) {
      chunks.length = 0;
      sock.write(pgFrame(0x70, Buffer.from(password + '\0', 'utf8')));
      await wait(150);
    }
  }
  const session = {
    sock,
    query: async (sql) => {
      chunks.length = 0;
      sock.write(pgFrame(0x51, Buffer.from(sql + '\0', 'utf8')));
      await wait(180);
      return parseFrames(Buffer.concat(chunks));
    },
    close: () => sock.end(),
  };
  return session;
}

// ---------------------------------------------------------------------------
// A23-S15-01 PG 只读账号不得被前置 SQL 注释绕过写守卫
// ---------------------------------------------------------------------------
t('A23-S15-01 只读账号 plain/行注释/块注释 INSERT 均被 42501 拒绝', async () => {
  const { createPgServer } = require(path.join(ROOT, 'lib', 'pg_server.js'));
  const srv = createPgServer({
    port: 0,
    host: '127.0.0.1',
    dataDir: null,
    auth: {
      admin: { password: 'adminpw', databases: ['app'], authMethod: 'cleartext' },
      ro: { password: 'ropw', databases: ['app'], readOnly: true, authMethod: 'cleartext' },
    },
  });
  await new Promise((r) => srv.listen(r));
  try {
    const admin = await pgOpenSession(srv, 'admin', 'adminpw', 'app');
    await admin.query('DROP TABLE IF EXISTS t');
    await admin.query('CREATE TABLE t (id INT)');
    await admin.query('INSERT INTO t VALUES (1)');

    const ro = await pgOpenSession(srv, 'ro', 'ropw', 'app');
    const probes = [
      ['plain INSERT', 'INSERT INTO t VALUES (2)'],
      ['line-comment INSERT', '-- c\nINSERT INTO t VALUES (3)'],
      ['block-comment INSERT', '/* c */ INSERT INTO t VALUES (4)'],
    ];
    for (const [label, sql] of probes) {
      const frames = await ro.query(sql);
      const err = frames.find((f) => f.type === 0x45);
      assert.ok(err, `${label}: 应返回 ErrorResponse 帧`);
      assert.strictEqual(pgErrState(err.payload), '42501', `${label}: sqlState 应为 42501`);
    }
    const sel = await ro.query('SELECT id FROM t ORDER BY id');
    // 表内基线 id=1 仍在；三条探测写入均未落库
    const dataRows = sel.filter((f) => f.type === 0x44);
    assert.strictEqual(dataRows.length, 1, '只读探测后表内应只剩基线一行');
    ro.close();
    admin.close();
  } finally {
    srv.close();
  }
});

// ---------------------------------------------------------------------------
// A23-S15-02 README.zh.md 横幅版本与 package.json 一致，且发版门禁覆盖中文 README
// ---------------------------------------------------------------------------
t('A23-S15-02 README.zh.md 横幅版本 == package.json，release.js 校验 README.zh.md', async () => {
  const pkg = JSON.parse(read('package.json'));
  const readmeEn = read('README.md');
  const readmeZh = read('README.zh.md');
  const release = read('scripts/release.js');

  const banner = (md) => (md.match(/\*\*v?(\d+\.\d+\.\d+[^*]*)\*\*/) || [])[1];
  assert.strictEqual(banner(readmeZh), pkg.version, 'README.zh.md 横幅应与 package.json 一致');
  assert.strictEqual(banner(readmeEn), pkg.version, 'README.md 横幅应与 package.json 一致');
  assert.ok(/README\.zh\.md/.test(release), '发版脚本应纳入 README.zh.md');
  assert.ok(/readmeZh\.includes\('\*\*v'/.test(release), '发版脚本应校验 README.zh.md 横幅存在');
  assert.ok(/write\('README\.zh\.md'/.test(release), '发版脚本应回写 README.zh.md 横幅');
});

// ---------------------------------------------------------------------------
// A23-S15-03 PLUGINS.md 的 XQL vendored 版本与运行时 xql.version 一致
// ---------------------------------------------------------------------------
t('A23-S15-03 PLUGINS.md XQL 版本标注 == 运行时 xql.version', async () => {
  const pluginsMd = read('PLUGINS.md');
  const docVersion = (pluginsMd.match(/vendored from `vexify-org\/XQL` v?(\d+\.\d+\.\d+)/) || [])[1];
  const xqlMod = require(path.join(ROOT, 'lib', 'xql'));
  assert.strictEqual(docVersion, xqlMod.xql.version);
});

// ---------------------------------------------------------------------------
// A23-S15-05 顶层 uninstall / remove 命令已在 cli.md 登记
// ---------------------------------------------------------------------------
t('A23-S15-05 cli.md 记载 jsql uninstall 与 jsql remove', async () => {
  const cli = read('doc/cli.md');
  const bin = read('bin/jsql');
  const binCommands = [...bin.matchAll(/\.command\('([a-z-]+)'/g)].map((m) => m[1]);
  assert.ok(binCommands.includes('uninstall'));
  assert.ok(binCommands.includes('remove'));
  assert.ok(/jsql uninstall\b/.test(cli), 'cli.md 应登记顶层 uninstall');
  assert.ok(/jsql remove\b/.test(cli), 'cli.md 应登记 remove 别名');
  for (const opt of ['--yes', '--keep-data', '--global', '--all', '--dry-run', '--json']) {
    assert.ok(cli.includes(opt), `uninstall 选项 ${opt} 应在 cli.md 出现`);
  }
});

// ---------------------------------------------------------------------------
// A23-S15-06 单协议服务导出在 cli.md 完整列出（含 createMysqlServer）
// ---------------------------------------------------------------------------
t('A23-S15-06 cli.md 列出全部四个单协议服务构造器', async () => {
  const cli = read('doc/cli.md');
  const index = read('index.js');
  const all = ['createMysqlServer', 'createPgServer', 'createMongoServer', 'createRedisServer'];
  for (const name of all) {
    assert.ok(index.includes(name), `index.js 应导出 ${name}`);
    assert.ok(cli.includes(name), `cli.md 应列出 ${name}`);
  }
});

// ---------------------------------------------------------------------------
// A23-S15-07 tui 命令声明选项均在 cli.md 说明（--dialect/-t）
// ---------------------------------------------------------------------------
t('A23-S15-07 tui 选项 data-dir/db/dialect 均在 cli.md 说明', async () => {
  const cli = read('doc/cli.md');
  const bin = read('bin/jsql');
  const block = bin.slice(bin.indexOf(".command('tui'"), bin.indexOf(".command('redis'"));
  const declared = [...block.matchAll(/sub\.option\('([a-z-]+)'/g)].map((m) => m[1]);
  assert.deepStrictEqual(declared.sort(), ['data-dir', 'db', 'dialect'].sort());
  for (const f of declared) assert.ok(cli.includes('--' + f), `cli.md 应记载 --${f}`);
  assert.ok(/--dialect, -t/.test(cli), 'cli.md 应记载 --dialect/-t 别名');
});

// ---------------------------------------------------------------------------
// A23-S15-08 bench --n 兼容别名已文档化
// ---------------------------------------------------------------------------
t('A23-S15-08 bench --n 别名在 cli.md 说明', async () => {
  const cli = read('doc/cli.md');
  const bin = read('bin/jsql');
  const block = bin.slice(bin.indexOf(".command('bench'"), bin.indexOf(".command('ui'"));
  const declared = [...block.matchAll(/sub\.option\('([a-z-]+)'/g)].map((m) => m[1]);
  assert.ok(declared.includes('n'));
  assert.ok(cli.includes('--n'), 'cli.md 应记载 --n');
  assert.ok(/--n[^\n]*alias of `--rows`|`--n` is a compatible alias of `--rows`/.test(cli), '应说明 --n 等价 --rows');
});

// ---------------------------------------------------------------------------
// A23-S15-09 SECURITY.md 受支持版本表覆盖当前发布版本
// ---------------------------------------------------------------------------
t('A23-S15-09 SECURITY.md 支持表覆盖当前 6.12.x', async () => {
  const pkg = JSON.parse(read('package.json'));
  const sec = read('SECURITY.md');
  const currentMajorMinor = pkg.version.replace(/\.\d+$/, '.x');
  assert.ok(sec.includes(currentMajorMinor) || sec.includes(pkg.version), '支持表应提及当前版本');
  const rows = sec.split(/\r?\n/).filter((l) => /^\|\s*[^|]+\|\s*(Yes|No)\s*\|/.test(l));
  assert.ok(rows.length >= 2, '应保留 Yes/No 两行支持矩阵');
  assert.ok(!/6\.10\.x\s*\|\s*Yes/.test(sec), '旧 6.10.x 不应再被标为受支持');
});

// ---------------------------------------------------------------------------
// A23-S15-10 architecture.md 行数 / 测试文件数与基线一致，不再绑定过期快照
// ---------------------------------------------------------------------------
t('A23-S15-10 architecture.md 行数与测试文件数为当前基线口径', async () => {
  const arch = read('doc/architecture.md');
  const lineCount = (rel) => read(rel).split(/\r?\n/).length;
  const claimed = {
    'lib/sql.js': 15.8,
    'lib/database.js': 4.9,
    'lib/table.js': 3.3,
  };
  for (const [f, k] of Object.entries(claimed)) {
    const actual = lineCount(f) / 1000;
    assert.ok(Math.abs(actual - k) <= 0.15, `${f} 文档 ~${k}k 与实测 ${actual.toFixed(1)}k 不符`);
  }
  const serverActual = {
    'lib/mongo_server.js': 2.6, 'lib/mysql_server.js': 2.5, 'lib/pg_server.js': 2.3,
  };
  for (const [f, k] of Object.entries(serverActual)) {
    const actual = lineCount(f) / 1000;
    assert.ok(Math.abs(actual - k) <= 0.15, `${f} 文档 ~${k}k 与实测 ${actual.toFixed(1)}k 不符`);
  }
  const testFiles = fs.readdirSync(path.join(ROOT, 'test')).filter((f) => f.endsWith('.js')).length;
  assert.ok(testFiles > 200, 'test/ 目录应包含大量回归用例');
  assert.ok(!/237 test files/.test(arch), '不应再保留过期的 237 测试文件数');
  assert.ok(!/\d+\s+test files/.test(arch), '测试文件数应为定性描述，不绑定具体快照数字');
  assert.ok(/issue-\*\.test\.js/.test(arch), '应提及 issue-* 回归测试');
  assert.ok(/approximate snapshots?/.test(arch), '应标注行数为近似快照、随版本变化');
});

// ---------------------------------------------------------------------------
// A23-S15-11 README 布局表准确区分 bin/ 与 src/cli/ 职责
// ---------------------------------------------------------------------------
t('A23-S15-11 README 布局表不再把 src/ 标为 CLI 解析/分派目录', async () => {
  const readme = read('README.md');
  const binJsql = read('bin/jsql');
  const srcCliIndex = read('src/cli/index.js');
  assert.ok(!/`src\/`\s*\|\s*CLI source/.test(readme), '不应再有 `src/ | CLI source ...` 行');
  assert.ok(/`bin\/`\s*\|/.test(readme), '布局表应保留 bin/ 行');
  assert.ok(/`src\/cli\/`\s*\|/.test(readme), '布局表应描述 src/cli/');
  assert.ok(/\.command\('/.test(binJsql) && /yaggs|rejectUnknownFlags/.test(binJsql), 'bin/jsql 承载命令分派/旗标解析');
  assert.ok(/module\.exports\s*=\s*\{[\s\S]*plugin/.test(srcCliIndex), 'src/cli 仅导出 plugin 子命令');
});

// ---------------------------------------------------------------------------
// A23-S15-12 cli.md 仅保留一个 server 小节
// ---------------------------------------------------------------------------
t('A23-S15-12 cli.md 不出现重复的 ## server 小节', async () => {
  const cli = read('doc/cli.md').split(/\r?\n/);
  const serverHeadings = cli.filter((l) => /^##\s+server\b/i.test(l));
  assert.strictEqual(serverHeadings.length, 1);
});

// ---------------------------------------------------------------------------
// A23-S15-13 plugin 子命令别名 ls / remove 已文档化
// ---------------------------------------------------------------------------
t('A23-S15-13 cli.md 记载 plugin ls 与 plugin remove 别名', async () => {
  const cli = read('doc/cli.md');
  const bin = read('bin/jsql');
  const block = bin.slice(bin.indexOf(".command('plugin'"), bin.indexOf(".command('update'"));
  assert.ok(/case 'ls'/.test(block));
  assert.ok(/case 'remove'/.test(block));
  assert.ok(/jsql plugin ls\b/.test(cli), '应记载 jsql plugin ls（list 别名）');
  assert.ok(/jsql plugin remove\b/.test(cli), '应记载 jsql plugin remove（uninstall 别名）');
});

// ---------------------------------------------------------------------------
// A23-S15-14 api-reference.md 覆盖已公开的 Database 实例方法
// ---------------------------------------------------------------------------
t('A23-S15-14 api-reference.md 登记公开用户态实例方法', async () => {
  const Database = require(path.join(ROOT, 'lib', 'database.js'));
  const db = new Database(':memory:');
  const proto = Object.getPrototypeOf(db);
  const publicMethods = Object.getOwnPropertyNames(proto)
    .filter((n) => !n.startsWith('_') && n !== 'constructor' && typeof db[n] === 'function')
    .sort();
  const apiRef = read('doc/api-reference.md');
  const userFacing = publicMethods.filter((n) =>
    /^(attach|detach|createView|dropView|createTrigger|dropTrigger|convertToColumnar|convertToRow|exportCSV|importCSV|getWALInfo|getRecoveryReport|getViews|getTriggers|getVersions|createChangeStream|onChange)$/.test(n)
  );
  assert.ok(userFacing.length >= 17, '应覆盖复现清单列出的全部方法');
  for (const name of userFacing) {
    assert.ok(apiRef.includes(name), `api-reference.md 应登记 ${name}`);
  }
  db.stop();
});

// ---------------------------------------------------------------------------
// A23-S15-15 ui 选项 --allow-origin / --max-body / --readonly 已文档化
// ---------------------------------------------------------------------------
t('A23-S15-15 ui 选项全部在 cli.md 说明', async () => {
  const cli = read('doc/cli.md');
  const bin = read('bin/jsql');
  const block = bin.slice(bin.indexOf(".command('ui'"), bin.indexOf(".command('tui'"));
  const declared = [...block.matchAll(/sub\.option\('([a-z-]+)'/g)].map((m) => m[1]);
  for (const f of declared) {
    assert.ok(cli.includes('--' + f), `cli.md 应记载 --${f}`);
  }
  assert.ok(cli.includes('--allow-origin'));
  assert.ok(cli.includes('--max-body'));
  assert.ok(cli.includes('--readonly'));
});

// ---------------------------------------------------------------------------
(async () => {
  await Promise.all(pending);
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.error('FATAL', e);
  process.exit(1);
});
