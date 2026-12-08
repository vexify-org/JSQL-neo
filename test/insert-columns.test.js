/*
 * insertColumns — 列式零拷贝插入
 *   node test/insert-columns.test.js
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { JSQL } = require(path.join(__dirname, '..', 'lib', 'native_client'));

let vmemex = null;
try {
  vmemex = require('vmemex');
  if (typeof vmemex.open !== 'function') vmemex = null;
} catch {
  vmemex = null;
}

async function freshTable(db, name) {
  await db.createTable(name, {
    id: 'integer primary key auto_increment',
    name: 'string',
    age: 'integer',
    score: 'float',
  });
  return name;
}

test('insertColumns: numeric + string columns', async () => {
  const db = new JSQL();
  await db.start();
  const t = await freshTable(db, 'people');

  const names = ['Alice', 'Bob', '张三', 'D'];
  const blob = Buffer.from(names.join(''), 'utf8');
  const offsets = new Uint32Array(names.length + 1);
  let at = 0;
  for (let i = 0; i < names.length; i++) {
    offsets[i] = at;
    at += Buffer.byteLength(names[i], 'utf8');
  }
  offsets[names.length] = at;

  const ids = await db.insertColumns(t, {
    name: { offsets, data: blob },
    age: new Int32Array([30, 25, 41, 19]),
    score: new Float64Array([1.5, 2.25, 3.75, 4.5]),
  });

  assert.equal(ids.length, 4);
  const rows = await db.find(t, {});
  assert.deepEqual(
    rows.map(r => [r.name, r.age, r.score]),
    [
      ['Alice', 30, 1.5],
      ['Bob', 25, 2.25],
      ['张三', 41, 3.75],
      ['D', 19, 4.5],
    ]
  );
  await db.stop();
});

test('insertColumns: int64 / float32 / bool / u8', async () => {
  const db = new JSQL();
  await db.start();
  await db.createTable('nums', {
    big: 'integer',
    f: 'float',
    flag: 'boolean',
    small: 'integer',
  });

  const ids = await db.insertColumns('nums', {
    big: new BigInt64Array([7n, 900719925474099n]),
    f: new Float32Array([0.5, 1.25]),
    flag: new Uint8Array([1, 0]),
    small: new Uint8Array([255, 3]),
  });
  assert.equal(ids.length, 2);

  const rows = await db.find('nums', {});
  assert.equal(rows.length, 2);
  assert.equal(Number(rows[0].big), 7);
  assert.equal(rows[1].f, 1.25);
  assert.equal(Boolean(rows[0].flag), true);
  assert.equal(Boolean(rows[1].flag), false);
  assert.equal(rows[0].small, 255);
  await db.stop();
});

test('insertColumns: rejects mismatched row counts', async () => {
  const db = new JSQL();
  await db.start();
  await freshTable(db, 'bad');
  await assert.rejects(
    () =>
      db.insertColumns('bad', {
        age: new Int32Array([1, 2]),
        score: new Float64Array([1]),
      }),
    /length mismatch|expected/
  );
  await db.stop();
});

test('insertColumns: explicit fallback matches native results', async () => {
  const db = new JSQL();
  await db.start();
  await freshTable(db, 'fallback');
  const ids = await db.insertColumns(
    'fallback',
    { age: new Int32Array([11, 12]), score: new Float64Array([1, 2]) },
    { fallback: true }
  );
  assert.equal(ids.length, 2);
  const rows = await db.find('fallback', {});
  assert.deepEqual(rows.map(r => r.age), [11, 12]);
  await db.stop();
});

test('insertColumns: vmemex buffers are consumed zero-copy', { skip: !vmemex }, async () => {
  const space = vmemex.open();
  try {
    const n = 3;
    const ages = new Int32Array(space.alloc('ages', n * 4));
    ages.set([21, 22, 23]);
    const texts = ['a', 'bb', 'ccc'];
    const offsets = new Uint32Array(space.alloc('offsets', (n + 1) * 4));
    const blob = new Uint8Array(space.alloc('blob', 6));
    let at = 0;
    for (let i = 0; i < n; i++) {
      offsets[i] = at;
      for (const ch of Buffer.from(texts[i])) blob[at++] = ch;
    }
    offsets[n] = at;

    const db = new JSQL();
    await db.start();
    await db.createTable('shared', { name: 'string', age: 'integer' });
    await db.insertColumns('shared', {
      age: new Int32Array(space.get('ages')),
      name: {
        offsets: new Uint32Array(space.get('offsets')),
        data: new Uint8Array(space.get('blob')),
      },
    });
    const rows = await db.find('shared', {});
    assert.deepEqual(rows.map(r => [r.name, r.age]), [['a', 21], ['bb', 22], ['ccc', 23]]);
    await db.stop();
  } finally {
    space.close();
  }
});
