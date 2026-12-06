/*
 * audit11 PR02 regression: A/01–A/05（认证 / ACL / 孤儿事务）。
 *   node test/audit11-pr02.test.js
 *
 * 覆盖：
 *   A/01 PG 未配置认证且未开 noAuth 时默认拒绝（不再 trust 匿名放行）。
 *   A/02 PG 空口令账号只接受空口令，任意非空口令拒绝。
 *   A/03 会话断线后引擎侧未提交事务被回滚，不再遗留孤儿事务槽位阻塞后续 BEGIN。
 *   A/04 `databases: ['*']` 通配符识别为全局放行（MySQL / PG）。
 *   A/05 配置多用户 `auth` 映射后，Redis / Mongo 端口同样校验账号，未授权读写被拒。
 */
const path = require('path');
const ROOT = path.join(__dirname, '..');
const { createPgServer, PgConnection } = require(path.join(ROOT, 'lib', 'pg_server.js'));
const { createMysqlServer, MysqlConnection } = require(path.join(ROOT, 'lib', 'mysql_server.js'));
const { createRedisServer } = require(path.join(ROOT, 'lib', 'redis_server.js'));
const { createMongoServer } = require(path.join(ROOT, 'lib', 'mongo_server.js'));

let passed = 0, failed = 0;
function ok(name, cond, extra) {
  if (cond) { passed++; console.log('[OK]', name); }
  else { failed++; console.log('[FAIL]', name, extra !== undefined ? '→ ' + JSON.stringify(extra) : ''); }
}

function fakeSocket() {
  const chunks = [];
  return {
    chunks,
    write(b) { chunks.push(Buffer.isBuffer(b) ? b.toString() : String(b)); },
    end() { this._ended = true; },
    destroyed: false,
    on() {},
  };
}

(async () => {
  // ---- audit11 A/01：PG 默认不再 trust 匿名连接 --------------------------------
  {
    const denySrv = createPgServer({ port: 0, dataDir: ':memory:' });
    ok('A/01 未配置认证且未开 noAuth：匿名用户取到拒绝哨兵（被拒）',
      denySrv._userPassword('anon') === undefined);

    const trustSrv = createPgServer({ port: 0, dataDir: ':memory:', noAuth: true });
    ok('A/01 显式 noAuth: true 仍信任放行（迁移后的显式放行路径）',
      trustSrv._userPassword('anon') === '');

    const authedSrv = createPgServer({
      port: 0, dataDir: ':memory:',
      auth: { alice: { password: 'secret' } },
    });
    ok('A/01 配置了认证的账号，正确口令仍可通过认证',
      authedSrv._userPassword('alice') === 'secret');
  }

  // ---- audit11 A/02：PG 空口令账号不再无条件 trust ----------------------------
  {
    const srv = createPgServer({
      port: 0, dataDir: ':memory:',
      auth: { alice: { password: '' } },
    });
    ok('A/02 空口令账号条目可被识别（配置口令为空串）',
      srv._userPassword('alice') === '');

    // 非空口令 → 明文校验必须拒绝
    const bad = Object.create(PgConnection.prototype);
    bad.server = srv; bad.user = 'alice'; bad._authMethod = 'cleartext';
    bad.socket = fakeSocket();
    bad._send = () => {};
    bad._completeAuth = () => { bad._authed = true; };
    PgConnection.prototype._handleAuthMessage.call(bad, Buffer.from('whatever'));
    ok('A/02 空口令账号收到非空口令必须被拒', bad.socket._ended === true && !bad._authed);

    // 空口令 → 明文校验必须放行
    const good = Object.create(PgConnection.prototype);
    good.server = srv; good.user = 'alice'; good._authMethod = 'cleartext';
    good.socket = fakeSocket();
    good._send = () => {};
    good._completeAuth = () => { good._authed = true; };
    PgConnection.prototype._handleAuthMessage.call(good, Buffer.from(''));
    ok('A/02 空口令账号收到空口令仍可登录', !good.socket._ended && good._authed);
  }

  // ---- audit11 A/03：断线回滚孤儿事务，不阻塞后续 BEGIN -----------------------
  {
    const pgSrv = createPgServer({ port: 0, dataDir: ':memory:', noAuth: true });
    const pgEng = await pgSrv._getEngine(null);
    await pgEng.beginTx();
    ok('A/03 前置：PG 事务处于活动状态', pgEng.hasActiveTx());
    const stub = Object.create(PgConnection.prototype);
    stub.server = pgSrv; stub.database = null; stub._pid = 0; stub._secret = 0;
    stub._listenChannels = new Set();
    PgConnection.prototype._onClose.call(stub);
    await new Promise(r => setTimeout(r, 30));
    ok('A/03 PG 断线后孤儿事务已回滚，后续会话 BEGIN 不再被阻塞', !pgEng.hasActiveTx());

    const mySrv = createMysqlServer({ port: 0, dataDir: ':memory:', noAuth: true });
    const myEng = await mySrv._getEngine(null);
    await myEng.beginTx();
    ok('A/03 前置：MySQL 事务处于活动状态', myEng.hasActiveTx());
    const mStub = Object.create(MysqlConnection.prototype);
    mStub.server = mySrv; mStub.currentDb = null;
    MysqlConnection.prototype._onClose.call(mStub);
    await new Promise(r => setTimeout(r, 30));
    ok('A/03 MySQL 断线后孤儿事务已回滚，后续会话 BEGIN 不再被阻塞', !myEng.hasActiveTx());
  }

  // ---- audit11 A/04：`databases: ['*']` 通配符全局放行 ------------------------
  {
    const my = createMysqlServer({
      port: 0, dataDir: ':memory:',
      auth: {
        root: { databases: ['*'] },
        bob: { databases: ['sales'] },
      },
    });
    ok('A/04 MySQL `[\'*\']` 通配符对任意库放行', my._canAccessDb('root', 'app') === true);
    ok('A/04 MySQL 受限用户访问未授权库被拒', my._canAccessDb('bob', 'app') === false);
    ok('A/04 MySQL 受限用户访问授权库仍放行', my._canAccessDb('bob', 'sales') === true);

    const pg = createPgServer({
      port: 0, dataDir: ':memory:',
      auth: {
        root: { databases: ['*'] },
        bob: { databases: ['sales'] },
      },
    });
    ok('A/04 PG `[\'*\']` 通配符对任意库放行', pg._canAccessDb('root', 'app') === true);
    ok('A/04 PG 受限用户访问未授权库被拒', pg._canAccessDb('bob', 'app') === false);
  }

  // ---- audit11 A/05：Redis / Mongo 接入同一套多用户认证 -----------------------
  {
    // Redis
    const redis = createRedisServer({
      port: 0, dataDir: null,
      auth: { alice: { password: 'secret' } },
    });
    let s = fakeSocket();
    redis._handle(s, 'GET', ['k'], 'GET');
    ok('A/05 Redis 未授权命令必须被拒（NOAUTH）', /NOAUTH/.test(s.chunks.join()));

    s = fakeSocket();
    redis._handle(s, 'AUTH', ['alice', 'wrong'], 'AUTH');
    ok('A/05 Redis 错误口令必须被拒', /invalid password/.test(s.chunks.join()));

    s = fakeSocket();
    redis._handle(s, 'AUTH', ['alice', 'secret'], 'AUTH');
    redis._handle(s, 'SET', ['k', 'v'], 'SET');
    redis._handle(s, 'GET', ['k'], 'GET');
    ok('A/05 Redis 正确凭据后仍可读写共享数据', /v/.test(s.chunks.join()));

    // Mongo
    const mongo = createMongoServer({
      port: 0, dataDir: ':memory:',
      auth: { alice: { password: 'secret' } },
    });
    const denied = mongo._authorize(fakeSocket(), 'insert', { insert: 'c', documents: [], $db: 'test' });
    ok('A/05 Mongo 未授权命令必须被拒（code 13）', denied && denied.ok === 0 && denied.code === 13);

    ok('A/05 Mongo 错误口令认证被拒',
      mongo._verifyAuthDoc('authenticate', { user: 'alice', pwd: 'wrong' }).ok === 0);
    ok('A/05 Mongo 正确口令认证通过',
      mongo._verifyAuthDoc('authenticate', { user: 'alice', pwd: 'secret' }).ok === 1);

    const authed = fakeSocket();
    mongo._authed.set(authed, true);
    await mongo._dispatch('insert', { insert: 'c', documents: [{ n: 1 }], $db: 'test' }, 1);
    const cnt = await mongo._dispatch('count', { count: 'c', query: {}, $db: 'test' }, 1);
    ok('A/05 Mongo 授权后仍可读写共享数据', cnt.n === 1);
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
})().catch(e => { console.error('FATAL', e); process.exit(1); });
