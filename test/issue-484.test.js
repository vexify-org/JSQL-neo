'use strict';
const assert = require('assert');
const net = require('net');
const { createMultiServer } = require('../lib/multiserver.js');

// #484: MultiServer 复用路径必须有连接数上限；超限新连接应被立即销毁，
// _sockets 集合不应随客户端数量无界增长。
(async () => {
  const MAX = 5;
  const srv = createMultiServer({ port: 0, host: '127.0.0.1', dataDir: ':memory:', noAuth: true, maxConnections: MAX });
  await new Promise(res => srv.listen(res));
  const port = srv.address.port;

  const socks = [];
  for (let i = 0; i < 20; i++) {
    const s = net.connect({ port, host: '127.0.0.1' });
    s.on('error', () => {});
    socks.push(s);
  }
  await new Promise(res => setTimeout(res, 400));
  assert(srv._sockets.size <= MAX, `跟踪的 socket 数 ${srv._sockets.size} 应 <= 上限 ${MAX}`);

  for (const s of socks) s.destroy();
  await new Promise(res => srv.close(res));
  console.log('issue-484: PASS');
})().catch(e => {
  console.error('issue-484: FAIL', e.message);
  process.exit(1);
});
