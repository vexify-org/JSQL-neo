// audit10 G8 回归测试：#680（redis 非数字端口残留域套接字）、#683（端口 errno 裸文案）、
// #673（PG = ANY($1) 绑定数组未解析）、#674（Redis 常用命令缺失）、#675（无主键表 UPDATE 被拒）。
// 全部经公共 API / 真实 CLI 子进程断言外部可观测行为，不依赖外部驱动包。
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { Database } = require('../index.js');
const { executeSQL } = require('../lib/sql.js');
const { createRedisServer } = require('../lib/redis_server.js');

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`ok - ${name}`); }
  catch (e) { failed++; console.error(`not ok - ${name}\n  ${e && e.message}`); }
}

const OPTS = { safety: false };
async function exec(db, sql, params) {
  try { return await executeSQL(db, sql, params || [], OPTS); }
  catch (e) { return { __error: e }; }
}
const isErr = (r) => r && r.__error;
const firstCol = (r) => (r.rows || []).map((row) => (Array.isArray(row) ? row[0] : row.id));

const CLI_BIN = path.join(__dirname, '..', 'bin', 'jsql');
function runCli(args, cwd) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI_BIN, ...args], {
      cwd,
      env: { ...process.env, JSQL_NO_STAR_NAG: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '', stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}
const mkDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'a10g8-'));

(async () => {
// ---------- #673：PG = ANY($1) 绑定数组参数 ----------
await t('#673 = ANY($1) 绑定数组展开为集合，返回命中行 1、3', async () => {
  const db = new Database(':memory:');
  await exec(db, 'CREATE TABLE an (id INT, name VARCHAR(10))');
  await exec(db, "INSERT INTO an VALUES (1,'a'),(2,'b'),(3,'c')");
  const r = await exec(db, 'SELECT id FROM an WHERE id = ANY($1)', [[1, 3]]);
  assert(!isErr(r), '查询不应报错: ' + (isErr(r) && r.__error.message));
  assert.deepStrictEqual(firstCol(r).sort((a, b) => a - b), [1, 3]);
  await db.close();
});

await t('#673 = ANY($1::int[]) 数组类型标注写法可用', async () => {
  const db = new Database(':memory:');
  await exec(db, 'CREATE TABLE an (id INT, name VARCHAR(10))');
  await exec(db, "INSERT INTO an VALUES (1,'a'),(2,'b'),(3,'c')");
  const r = await exec(db, 'SELECT id FROM an WHERE id = ANY($1::int[])', [[1, 3]]);
  assert(!isErr(r), '查询不应报错: ' + (isErr(r) && r.__error.message));
  assert.deepStrictEqual(firstCol(r).sort((a, b) => a - b), [1, 3]);
  await db.close();
});

await t('#673 = ANY(SELECT ...) 子查询形态不回归', async () => {
  const db = new Database(':memory:');
  await exec(db, 'CREATE TABLE an (id INT, name VARCHAR(10))');
  await exec(db, "INSERT INTO an VALUES (1,'a'),(2,'b'),(3,'c')");
  const r = await exec(db, 'SELECT id FROM an WHERE id = ANY(SELECT id FROM an WHERE id > 1)');
  assert(!isErr(r), '查询不应报错: ' + (isErr(r) && r.__error.message));
  assert.deepStrictEqual(firstCol(r).sort((a, b) => a - b), [2, 3]);
  await db.close();
});

// ---------- #675：无主键表 UPDATE ----------
await t('#675 无主键表 UPDATE 按行定位成功，与 DELETE 口径一致', async () => {
  const db = new Database(':memory:');
  await exec(db, 'CREATE TABLE nopk (id INT, v INT)');
  await exec(db, "INSERT INTO nopk VALUES (1,10),(2,20)");
  const u = await exec(db, 'UPDATE nopk SET v = v + 1 WHERE id = 1');
  assert(!isErr(u), 'UPDATE 不应报错: ' + (isErr(u) && u.__error.message));
  assert.strictEqual(u.affectedRows, 1);
  const r = await exec(db, 'SELECT id, v FROM nopk WHERE id = 1');
  assert.deepStrictEqual(r.rows[0], [1, 11]);
  const d = await exec(db, 'DELETE FROM nopk WHERE id = 2');
  assert(!isErr(d), 'DELETE 不应报错: ' + (isErr(d) && d.__error.message));
  await db.close();
});

// ---------- #674：Redis 常用命令 ----------
await t('#674 SUNION/SINTER/SDIFF/SMOVE/HINCRBY/INCRBYFLOAT/MSETNX/GETRANGE/SETRANGE/RPOPLPUSH/LINSERT/GETDEL/GETSET 返回正确类型与形状', async () => {
  const srv = createRedisServer({ port: 0, dataDir: ':memory:' });
  await new Promise((resolve) => srv.listen(resolve));
  const ex = (cmd, ...args) => srv.execute(cmd, args);

  ex('SET', 'k', 'hello');
  ex('SADD', 'a', '1', '2', '3');
  ex('SADD', 'b', '2', '3', '4');
  ex('HSET', 'h', 'f', '5');
  ex('RPUSH', 'l', 'x', 'z');
  ex('SET', 'str', 'hello');

  // GETSET：返回旧值（bulk string），写入新值
  assert.strictEqual(ex('GETSET', 'k', 'v'), 'hello');
  assert.strictEqual(ex('GET', 'k'), 'v');

  // 集合运算：返回成员数组
  assert.deepStrictEqual([...ex('SUNION', 'a', 'b')].sort(), ['1', '2', '3', '4']);
  assert.deepStrictEqual([...ex('SINTER', 'a', 'b')].sort(), ['2', '3']);
  assert.deepStrictEqual([...ex('SDIFF', 'a', 'b')].sort(), ['1']);

  // SMOVE：返回整数 1（移动成功），源集移除、目标集加入
  assert.strictEqual(ex('SMOVE', 'a', 'b', '1'), 1);
  assert.strictEqual(ex('SISMEMBER', 'b', '1'), 1);
  assert.strictEqual(ex('SISMEMBER', 'a', '1'), 0);

  // HINCRBY：返回整数自增结果
  assert.strictEqual(ex('HINCRBY', 'h', 'f', 1), 6);
  assert.strictEqual(ex('HGET', 'h', 'f'), '6');

  // INCRBYFLOAT：返回 bulk 字符串浮点
  assert.strictEqual(ex('INCRBYFLOAT', 'k2', 0.5), '0.5');
  assert.strictEqual(ex('INCRBYFLOAT', 'k2', 0.5), '1');

  // MSETNX：全部缺失返回 1，命中已存在键返回 0
  assert.strictEqual(ex('MSETNX', 'a1', 'x', 'b1', 'y'), 1);
  assert.strictEqual(ex('MSETNX', 'a1', 'z'), 0);

  // GETRANGE：返回子串 bulk
  assert.strictEqual(ex('GETRANGE', 'str', 0, 2), 'hel');
  // SETRANGE：返回写入后字符串长度（整数）
  assert.strictEqual(ex('SETRANGE', 'str', 0, 'yo'), 5);
  assert.strictEqual(ex('GET', 'str'), 'yollo');

  // RPOPLPUSH：弹出源列表尾元素并压入目标列表头，返回该元素
  assert.strictEqual(ex('RPOPLPUSH', 'l', 'dest'), 'z');
  assert.deepStrictEqual(ex('LRANGE', 'l', 0, -1), ['x']);

  // LINSERT：返回插入后列表长度（整数），pivot 缺失返回 0
  assert.strictEqual(ex('LINSERT', 'l', 'BEFORE', 'x', 'y'), 2);
  assert.deepStrictEqual(ex('LRANGE', 'l', 0, -1), ['y', 'x']);

  // GETDEL：返回旧值并删除键
  assert.strictEqual(ex('GETDEL', 'k'), 'v');
  assert.strictEqual(ex('GET', 'k'), null);

  srv.stop();
});

// ---------- #680：redis --port 非数字参数校验 ----------
await t('#680 redis --port 非数字在参数校验阶段报错退出，不在 cwd 留域套接字', async () => {
  const dir = mkDir();
  const r = await runCli(['redis', '--port', 'abc'], dir);
  assert.notStrictEqual(r.code, 0, '非法端口必须非零退出');
  assert.match(r.stderr, /--port/);
  assert.match(r.stderr, /abc/);
  assert.ok(!fs.existsSync(path.join(dir, 'abc')), 'cwd 不得残留 abc 套接字文件');
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---------- #683：端口非法/占用的中文可操作文案 ----------
await t('#683 超范围端口给出指向 --port 的取值范围提示', async () => {
  const dir = mkDir();
  const r = await runCli(['serve', '--port', '70000', '--no-auth'], dir);
  assert.notStrictEqual(r.code, 0);
  assert.match(r.stderr, /--port/);
  assert.match(r.stderr, /65535/);
  fs.rmSync(dir, { recursive: true, force: true });
});

await t('#683 端口占用给出 EADDRINUSE 中文提示与换端口建议', async () => {
  const dir = mkDir();
  const port = 42000 + Math.floor(Math.random() * 100);
  const first = spawn(process.execPath, [CLI_BIN, 'serve', '--port', String(port), '--no-auth'], {
    cwd: dir,
    env: { ...process.env, JSQL_NO_STAR_NAG: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await new Promise((resolve) => {
    let buf = '';
    const onData = (d) => {
      buf += d;
      if (buf.includes('multi-protocol server')) { first.stdout.off('data', onData); resolve(); }
    };
    first.stdout.on('data', onData);
  });
  const r = await runCli(['serve', '--port', String(port), '--no-auth'], dir);
  assert.notStrictEqual(r.code, 0);
  assert.match(r.stderr, /EADDRINUSE/);
  assert.match(r.stderr, /--port/);
  first.kill();
  await new Promise((resolve) => first.on('exit', resolve));
  fs.rmSync(dir, { recursive: true, force: true });
});

console.log(`${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
})();
