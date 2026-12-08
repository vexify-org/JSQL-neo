# memex

Zero-copy memory exchange between JavaScript and Rust — in one process, or across
processes through a memory-mapped file.

`memex` does not encode data. It doesn't parse JSON, doesn't walk CSV, doesn't
invent a text format. It hands you an `ArrayBuffer` whose backing store **is** the
pool memory, so writing to it from JS and reading it from native (or another
process) costs zero copies.

## Install

```sh
npm install memex
```

The npm package ships prebuilt binaries for common platforms. From source:

```sh
npm run build   # requires a Rust toolchain
```

## API

Six lowercase words. All of them are function calls.

```js
const { open } = require('memex');

const m = open();                       // in-process pool
const s = open('/tmp/space.mem', 64e6); // shared memory, visible to other processes
```

| call | returns | meaning |
| --- | --- | --- |
| `open()` | `Space` | anonymous in-process pool |
| `open(path, size)` | `Space` | file-backed shared memory (created when new) |
| `alloc(name, bytes)` | `ArrayBuffer` | reserve bytes under `name`, zero-copy writable |
| `get(name)` | `ArrayBuffer` | zero-copy view of an existing region |
| `drop(name)` | `void` | remove the name |
| `keys()` | `string[]` | all live names, sorted |
| `close()` | `void` | release the pool |

```js
const m = open();

const ids = new Int32Array(m.alloc('users.id', 4 * n));
const names = new Uint8Array(m.alloc('users.name_blob', blobLen));

for (let i = 0; i < n; i++) ids[i] = i + 1;

// later, anywhere in the same process
const again = new Int32Array(m.get('users.id'));  // same memory, no copy
```

`alloc` and `get` both return a fresh `ArrayBuffer` object; the bytes behind them
are the same. Verified in `test/basic.test.js`.

### Across processes

```js
// process A
const a = open('/tmp/space.mem', 64e6);
new Float64Array(a.alloc('metrics', 8 * n)).set(values);
a.close();

// process B (or A, later)
const b = open('/tmp/space.mem');
const view = new Float64Array(b.get('metrics'));
```

Processes share the page cache; writes are visible immediately. `close()` flushes
the mapping. See `test/shared.test.js`.

## Wire layout

There is no serializer. The file is:

```
[ header 4096 B ][ data ... ]
   0  u32  magic "MEX1"
   4  u16  version
   6  u16  flags
   8  u64  used          (bytes used in the data area)
  16  u32  count         (live entries, max 63)
  64  entry[0] ...       (64 B each: name[32], offset u64, length u64)
```

Allocations are bump-allocated, 8-byte aligned (`Float64Array` safe). The pool
never compacts, so pointers stay stable for the life of the space.

## Benchmark

1,000,000 rows × 5 columns (`i32`, `i32`, `f64`, `f64`, `u8`), 24 MB of payload.
Node 24, Linux x64, 2 vCPU sandbox. Best of 5 runs, `npm run bench`.

| path | time | throughput |
| --- | ---: | ---: |
| object insert | 12.8 ms | 78.0 Mrows/s |
| `JSON.stringify` | 264.6 ms | 3.8 Mrows/s |
| `JSON.parse` | 301.8 ms | 3.3 Mrows/s |
| copy into one `Buffer` (interleaved) | 2.5 ms | 399.9 Mrows/s (9.3 GB/s) |
| **memex write (fill columns)** | 13.6 ms | 73.4 Mrows/s (1.7 GB/s) |
| **memex copy-in (`.set()`)** | 8.0 ms | 124.5 Mrows/s (2.9 GB/s) |
| **memex read (zero-copy)** | 7.0 ms | 142.8 Mrows/s (3.3 GB/s) |
| **memex mmap copy-in (incl. flush)** | 27.1 ms | 36.9 Mrows/s (0.9 GB/s) |

What the numbers mean:

- JSON costs **~570 ms** to serialize + parse the same payload; memex reads it
  back in 7 ms because there is nothing to parse.
- `memex copy-in` is a plain `set()` (memcpy) plus the pool's zero-fill safety.
- The interleaved `Buffer` row copies faster in isolation, but it is a fixed
  row layout: column reads then require striding, and producers must know the
  schema. memex gives per-column contiguous storage for free.

Reproduce with `npm run bench`.

## Safety contract

`memex` is a borrow, not an ownership transfer. Violating these is use-after-free:

1. **Do not use a returned `ArrayBuffer` after `close()`.** The mapping is gone.
2. **Do not `drop()` a name while a buffer for it is still in use** — the bytes
   stay mapped until `close()`, but the name lookup no longer resolves.
3. **Single writer per shared file.** The file lock serializes `alloc` / `drop`;
   concurrent writers should coordinate themselves.
4. **Keep the `Space` alive** while holding buffers. The `Space` owns the memory.
5. Shared entries are capped at **63** per file and names at **31 UTF-8 bytes**.

## License

MIT
