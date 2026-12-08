'use strict';

// 1M rows x 5 columns: object insert / JSON wire / copy baseline / memex zero-copy.
const { performance } = require('node:perf_hooks');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { open } = require('..');

const N = 1_000_000;
const COLS = 5;

function stats(times) {
  times.sort((a, b) => a - b);
  return times[0];
}

function bench(fn, runs = 5) {
  fn(); // warmup
  const times = [];
  for (let i = 0; i < runs; i++) {
    const t = performance.now();
    fn();
    times.push(performance.now() - t);
  }
  return stats(times);
}

function report(label, ms, bytes) {
  const rows = (N / ms) * 1000;
  const mb = bytes / 1024 / 1024;
  const mbps = mb / (ms / 1000) || 0;
  console.log(
    label.padEnd(26),
    ms.toFixed(1).padStart(8) + ' ms',
    (rows / 1e6).toFixed(2).padStart(8) + ' Mrows/s',
    (mbps / 1024).toFixed(2).padStart(8) + ' GB/s'
  );
}

console.log(`rows=${N} cols=${COLS}\n`);

// --- 1. object rows -------------------------------------------------------
let rows;
const objectMs = bench(() => {
  rows = new Array(N);
  for (let i = 0; i < N; i++) {
    rows[i] = {
      id: i,
      qty: i & 0xff,
      price: i * 0.5,
      score: i / 3,
      flag: i & 1,
    };
  }
});
report('object insert', objectMs, 0);

// --- 2. JSON wire (stringify + parse) ------------------------------------
let json;
const stringifyMs = bench(() => {
  json = JSON.stringify(rows);
});
report('JSON.stringify', stringifyMs, 0);

let parsed;
const parseMs = bench(() => {
  parsed = JSON.parse(json);
});
report('JSON.parse', parseMs, 0);

// --- 3. copy baseline: interleaved DataView into one Buffer --------------
const rowBytes = 4 + 4 + 8 + 8 + 1;
const total = N * rowBytes;
const buf = Buffer.allocUnsafe(total);
const copyMs = bench(() => {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let o = 0;
  for (let i = 0; i < N; i++) {
    dv.setInt32(o, i, true);
    dv.setInt32(o + 4, i & 0xff, true);
    dv.setFloat64(o + 8, i * 0.5, true);
    dv.setFloat64(o + 16, i / 3, true);
    dv.setUint8(o + 24, i & 1);
    o += rowBytes;
  }
});
report('copy into Buffer', copyMs, total);

// --- 4. memex: write columns zero-copy -----------------------------------
let m;
const writeMs = bench(() => {
  if (m) m.close();
  m = open();
  const id = new Int32Array(m.alloc('id', N * 4));
  const qty = new Int32Array(m.alloc('qty', N * 4));
  const price = new Float64Array(m.alloc('price', N * 8));
  const score = new Float64Array(m.alloc('score', N * 8));
  const flag = new Uint8Array(m.alloc('flag', N));
  for (let i = 0; i < N; i++) {
    id[i] = i;
    qty[i] = i & 0xff;
    price[i] = i * 0.5;
    score[i] = i / 3;
    flag[i] = i & 1;
  }
});
report('memex write (zero-copy)', writeMs, total);

// --- 5. memex: copy pre-built typed arrays into the pool -----------------
const src = {
  id: Int32Array.from({ length: N }, (_, i) => i),
  qty: Int32Array.from({ length: N }, (_, i) => i & 0xff),
  price: Float64Array.from({ length: N }, (_, i) => i * 0.5),
  score: Float64Array.from({ length: N }, (_, i) => i / 3),
  flag: Uint8Array.from({ length: N }, (_, i) => i & 1),
};
let m2;
const copyInMs = bench(() => {
  if (m2) m2.close();
  m2 = open();
  new Int32Array(m2.alloc('id', N * 4)).set(src.id);
  new Int32Array(m2.alloc('qty', N * 4)).set(src.qty);
  new Float64Array(m2.alloc('price', N * 8)).set(src.price);
  new Float64Array(m2.alloc('score', N * 8)).set(src.score);
  new Uint8Array(m2.alloc('flag', N)).set(src.flag);
});
report('memex copy-in (.set)', copyInMs, total);
m2.close();

// --- 6. memex: read columns ----------------------------------------------
let sum = 0;
const readMs = bench(() => {
  const id = new Int32Array(m.get('id'));
  const qty = new Int32Array(m.get('qty'));
  const price = new Float64Array(m.get('price'));
  const score = new Float64Array(m.get('score'));
  const flag = new Uint8Array(m.get('flag'));
  sum = 0;
  for (let i = 0; i < N; i++) {
    sum += id[i] + qty[i] + price[i] + score[i] + flag[i];
  }
});
report('memex read (zero-copy)', readMs, total);

// --- 7. memex: mmap-backed shared memory --------------------------------
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memex-bench-'));
let seq = 0;
const mmapWriteMs = bench(() => {
  const file = path.join(dir, 'space-' + seq++ + '.mem');
  const shared = open(file, total + 4096);
  new Int32Array(shared.alloc('id', N * 4)).set(src.id);
  new Int32Array(shared.alloc('qty', N * 4)).set(src.qty);
  new Float64Array(shared.alloc('price', N * 8)).set(src.price);
  new Float64Array(shared.alloc('score', N * 8)).set(src.score);
  new Uint8Array(shared.alloc('flag', N)).set(src.flag);
  shared.close();
  fs.unlinkSync(file);
});
report('memex mmap copy-in', mmapWriteMs, total);
fs.rmSync(dir, { recursive: true, force: true });

if (sum === 0) throw new Error('unreachable: checksum is zero');
m.close();

console.log('\nchecksum', sum.toFixed(0));
