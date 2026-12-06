// audit10 G2 回归测试：#662, #664, #666, #667, #682
// 文档/选项类断言实现读取对应选项与文档文本；bin 别名类走真实 pack + 本地安装子进程断言。
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const { Database, executeSQL, createRedisServer, createMongoServer } = require(path.join(ROOT, 'index.js'));

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`ok - ${name}`); }
  catch (e) { failed++; console.error(`not ok - ${name}\n  ${e && e.message}`); }
}

const readDoc = (rel) => fs.readFileSync(path.join(ROOT, 'doc', rel), 'utf8');

async function dropIndexTrial(opts) {
  const db = new Database(':memory:');
  await executeSQL(db, 'CREATE TABLE orders(email TEXT)');
  await executeSQL(db, 'CREATE UNIQUE INDEX idx_email ON orders(email)');
  try {
    const r = await executeSQL(db, 'DROP INDEX idx_email ON orders', opts);
    db.close();
    return { ok: true, message: r.message };
  } catch (e) {
    db.close();
    return { ok: false, message: e.message };
  }
}

(async () => {
// ---------- #662：{ allowWrites: true } 是真正的写入/DDL 逃生阀，默认行为不变 ----------
await t('audit10 #662 allowWrites:true 放行 DROP INDEX；默认无选项仍被守卫拦截', async () => {
  const blocked = await dropIndexTrial(undefined);
  assert.strictEqual(blocked.ok, false, '默认模式 DROP INDEX 必须仍被拦截');
  assert.match(blocked.message, /security policy: DROP INDEX idx_email/);

  const granted = await dropIndexTrial({ allowWrites: true });
  assert.strictEqual(granted.ok, true, 'allowWrites:true 应放行 DROP INDEX');
  assert.match(granted.message, /dropped/);

  const safetyOff = await dropIndexTrial({ safety: false });
  assert.strictEqual(safetyOff.ok, true, 'safety:false 行为保持不变');
});

await t('audit10 #662 allowWrites:true 不放开 dangerous 向量与注释（仅放行写入/DDL）', async () => {
  const db = new Database(':memory:');
  await executeSQL(db, 'CREATE TABLE t(a INT)');
  const sleep = await dropIndexTrialSafe(db, 'SELECT SLEEP(0)', { allowWrites: true });
  assert.match(sleep.message, /SLEEP/, 'SLEEP 仍须被 dangerous 守卫拦截');
  const comment = await dropIndexTrialSafe(db, 'SELECT 1 -- x', { allowWrites: true });
  assert.match(comment.message, /comments are disabled/, '注释仍须被注释守卫拦截');
  db.close();
});

// ---------- #664：Redis / MongoDB 文档示例端口为独立服务默认端口 6379 / 27017 ----------
await t('audit10 #664 redis.md / mongodb.md 不再误用 PG 端口 5432，端口与服务默认值一致', async () => {
  const redisDoc = readDoc('redis.md');
  assert.ok(!redisDoc.includes('5432'), 'redis.md 不应再出现 5432（PG 端口）');
  assert.ok(redisDoc.includes('6379'), 'redis.md 应使用 Redis 默认端口 6379');

  const mongoDoc = readDoc('mongodb.md');
  assert.ok(!mongoDoc.includes('5432'), 'mongodb.md 不应再出现 5432（PG 端口）');
  assert.ok(mongoDoc.includes('27017'), 'mongodb.md 应使用 MongoDB 默认端口 27017');

  const redis = createRedisServer({ dataDir: null });
  assert.strictEqual(redis.port, 6379, '独立 Redis 服务默认端口 6379');
  const mongo = createMongoServer({});
  assert.strictEqual(mongo.port, 27017, '独立 MongoDB 服务默认端口 27017');
});

// ---------- #666：守卫文档清单补上 DROP INDEX；默认 DROP INDEX 仍被拦截 ----------
await t('audit10 #666 守卫说明列出 DROP INDEX，索引小节示例附带放行选项', async () => {
  const api = readDoc('api-reference.md');
  const guardLine = api.split('\n').find((l) => l.includes('TRUNCATE') && l.includes('DROP'));
  assert.ok(guardLine && guardLine.includes('DROP INDEX'), 'api-reference.md 守卫清单应包含 DROP INDEX');
  assert.ok(api.includes('DROP INDEX idx_email ON orders", { allowWrites: true }'),
    '索引小节 DROP INDEX 示例应附带放行选项');

  const sqlRef = readDoc('sql-reference.md');
  assert.ok(sqlRef.includes('DROP INDEX'), 'sql-reference.md 守卫清单应包含 DROP INDEX');

  const blocked = await dropIndexTrial(undefined);
  assert.strictEqual(blocked.ok, false, '默认模式 DROP INDEX 仍被守卫拦截');
});

// ---------- #667：--port/-p 选项表不再列出无网络监听的 tui ----------
await t('audit10 #667 cli.md --port 行不再包含 tui；tui 子命令注册项也没有 port 选项', async () => {
  const cli = readDoc('cli.md');
  const portRow = cli.split('\n').find((l) => l.includes('--port, -p'));
  assert.ok(portRow, 'cli.md 应存在 --port/-p 选项行');
  assert.ok(!/tui/.test(portRow), '--port 可用命令列表不应再包含 tui');
  assert.ok(/serve/.test(portRow) && /redis/.test(portRow), '--port 仍应保留 serve / redis');

  const binSrc = fs.readFileSync(path.join(ROOT, 'bin', 'jsql'), 'utf8');
  const tuiBlock = binSrc.split(".command('tui'")[1].split('.command(')[0];
  assert.ok(tuiBlock, '应能定位 tui 子命令注册块');
  assert.ok(!/option\(['"]port['"]/.test(tuiBlock), 'tui 子命令未注册 --port 选项');
});

// ---------- #682：package.json bin 注册 jsql-neo 别名，真实安装后 .bin/jsql-neo 可执行 ----------
await t('audit10 #682 打包 bin 含 jsql-neo 别名；本地安装后 .bin/jsql-neo 可运行 version', async () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.strictEqual(pkg.bin['jsql'], './bin/jsql');
  assert.strictEqual(pkg.bin['jsql-neo'], './bin/jsql', 'bin 应注册 jsql-neo 别名指向 ./bin/jsql');
  const target = path.join(ROOT, pkg.bin['jsql-neo']);
  assert.ok(fs.existsSync(target), '别名目标 ./bin/jsql 必须存在');
  assert.ok(fs.readFileSync(target, 'utf8').split('\n')[0].startsWith('#!'), 'bin 目标须带 shebang');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jsql-neo-bin-'));
  const pack = spawnSync('npm', ['pack', '--pack-destination', tmp], {
    cwd: ROOT, encoding: 'utf8', env: Object.assign({}, process.env, { JSQL_OFFLINE: '1' }), timeout: 120000,
  });
  assert.strictEqual(pack.status, 0, 'npm pack 应成功: ' + (pack.stderr || pack.stdout));
  const tgz = fs.readdirSync(tmp).find((f) => f.endsWith('.tgz'));
  assert.ok(tgz, 'pack 应产出 tgz');

  const prefix = path.join(tmp, 'inst');
  const install = spawnSync('npm', ['install', '--prefix', prefix, '--no-save', '--no-optional', '--ignore-scripts', path.join(tmp, tgz)], {
    encoding: 'utf8', env: Object.assign({}, process.env, { JSQL_OFFLINE: '1' }), timeout: 120000,
  });
  assert.strictEqual(install.status, 0, '本地安装应成功: ' + (install.stderr || install.stdout));

  const binDir = path.join(prefix, 'node_modules', '.bin');
  const bins = fs.readdirSync(binDir);
  assert.ok(bins.includes('jsql-neo'), '安装后 .bin 应存在 jsql-neo');
  assert.ok(bins.includes('jsql'), '安装后 .bin 仍应存在 jsql');

  const ver = spawnSync(path.join(binDir, 'jsql-neo'), ['version'], {
    encoding: 'utf8', env: Object.assign({}, process.env, { JSQL_NO_STAR_NAG: '1', JSQL_OFFLINE: '1' }), timeout: 30000,
  });
  assert.strictEqual(ver.status, 0, 'jsql-neo version 退出码应为 0: ' + (ver.stderr || ver.stdout));
  assert.strictEqual(ver.stdout.trim(), pkg.version, 'jsql-neo 应回显包版本 ' + pkg.version);
});

console.log(`${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
})();

// 辅助：在给定 db 上跑单条 SQL，返回 { ok, message }（不关闭 db）
async function dropIndexTrialSafe(db, sql, opts) {
  try {
    const r = await executeSQL(db, sql, opts);
    return { ok: true, message: r.message || '' };
  } catch (e) {
    return { ok: false, message: e.message };
  }
}
