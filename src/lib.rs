//! memex — zero-copy memory exchange between JavaScript and Rust.
//!
//! Two modes, one API:
//! * `open()`            — anonymous in-process pool (heap chunks)
//! * `open(path, size)`  — file-backed shared memory (mmap), visible across processes
//!
//! JavaScript never copies bulk data: `alloc` / `get` return an external
//! `ArrayBuffer` whose backing store is the pool memory itself.

use std::collections::HashMap;
use std::fs::{File, OpenOptions};
use std::io::Read;
use std::path::Path;
use std::ptr;
use std::sync::{Mutex, MutexGuard};

use napi::bindgen_prelude::*;
use napi::{Env, JsArrayBuffer};
use napi_derive::napi;

/// "MEX1" little-endian.
const MAGIC: u32 = 0x3158_454D;
const VERSION: u16 = 1;

/// File layout: [header 4096][data ...]. Header:
///   0  u32 magic
///   4  u16 version
///   6  u16 flags
///   8  u64 used   (bytes used inside the data area)
///  16  u32 count  (live entries)
///  20  ...        reserved
///  64  entries    (64 bytes each)
const HEADER: usize = 4096;
const ENTRIES_OFF: usize = 64;
const ENTRY_SIZE: usize = 64;
const MAX_ENTRIES: usize = (HEADER - ENTRIES_OFF) / ENTRY_SIZE;
const NAME_MAX: usize = 32;

const ALIGN: usize = 8;
const DEFAULT_CHUNK: usize = 8 * 1024 * 1024;

struct Region {
  chunk: usize,
  off: usize,
  len: usize,
}

struct Heap {
  chunk_size: usize,
  chunks: Vec<Vec<u8>>,
  used: Vec<usize>,
  names: HashMap<String, Region>,
}

struct Map {
  mmap: memmap2::MmapMut,
  file: File,
  cap: usize,
}

enum Body {
  Heap(Heap),
  Map(Map),
}

#[napi]
pub struct Space {
  body: Mutex<Option<Body>>,
}

fn err(msg: impl Into<String>) -> Error {
  Error::from_reason(msg.into())
}

fn closed() -> Error {
  err("space is closed")
}

fn align_up(n: usize, a: usize) -> usize {
  (n + a - 1) & !(a - 1)
}

fn to_len(bytes: f64) -> Result<usize> {
  if !bytes.is_finite() || bytes < 0.0 || bytes > (usize::MAX as f64) {
    return Err(err("bytes must be a non-negative finite number"));
  }
  Ok(bytes as usize)
}

fn check_name(name: &str) -> Result<()> {
  let n = name.len();
  if n == 0 || n >= NAME_MAX {
    return Err(err(format!(
      "name must be 1..{} UTF-8 bytes (got {})",
      NAME_MAX - 1,
      n
    )));
  }
  if name.as_bytes().contains(&0) {
    return Err(err("name must not contain NUL"));
  }
  Ok(())
}

// ---------------------------------------------------------------------------
// raw little-endian accessors (no `&[u8]` aliasing on shared memory)
// ---------------------------------------------------------------------------

unsafe fn rd_u32(base: *const u8, off: usize) -> u32 {
  let mut b = [0u8; 4];
  ptr::copy_nonoverlapping(base.add(off), b.as_mut_ptr(), 4);
  u32::from_le_bytes(b)
}

unsafe fn rd_u64(base: *const u8, off: usize) -> u64 {
  let mut b = [0u8; 8];
  ptr::copy_nonoverlapping(base.add(off), b.as_mut_ptr(), 8);
  u64::from_le_bytes(b)
}

unsafe fn wr_u32(base: *mut u8, off: usize, v: u32) {
  ptr::copy_nonoverlapping(v.to_le_bytes().as_ptr(), base.add(off), 4);
}

unsafe fn wr_u64(base: *mut u8, off: usize, v: u64) {
  ptr::copy_nonoverlapping(v.to_le_bytes().as_ptr(), base.add(off), 8);
}

unsafe fn entry_name(base: *const u8, i: usize) -> String {
  let p = base.add(ENTRIES_OFF + i * ENTRY_SIZE);
  let mut out = Vec::with_capacity(NAME_MAX);
  for k in 0..NAME_MAX {
    let b = *p.add(k);
    if b == 0 {
      break;
    }
    out.push(b);
  }
  String::from_utf8_lossy(&out).into_owned()
}

unsafe fn find_entry(base: *const u8, count: usize, name: &str) -> Option<(usize, usize)> {
  let want = name.as_bytes();
  for i in 0..count {
    if entry_name(base, i).as_bytes() == want {
      let p = base.add(ENTRIES_OFF + i * ENTRY_SIZE);
      let off = rd_u64(p, 32) as usize;
      let len = rd_u64(p, 40) as usize;
      return Some((off, len));
    }
  }
  None
}

unsafe fn write_entry(base: *mut u8, i: usize, name: &str, off: usize, len: usize) {
  let p = base.add(ENTRIES_OFF + i * ENTRY_SIZE);
  ptr::write_bytes(p, 0, ENTRY_SIZE);
  ptr::copy_nonoverlapping(name.as_ptr(), p, name.len());
  wr_u64(p, 32, off as u64);
  wr_u64(p, 40, len as u64);
}

// ---------------------------------------------------------------------------
// heap
// ---------------------------------------------------------------------------

impl Heap {
  fn new(chunk_size: usize) -> Self {
    Self {
      chunk_size: chunk_size.max(4096),
      chunks: Vec::new(),
      used: Vec::new(),
      names: HashMap::new(),
    }
  }

  fn alloc(&mut self, name: &str, bytes: usize) -> Result<*mut u8> {
    check_name(name)?;
    if bytes == 0 {
      return Err(err("bytes must be > 0"));
    }
    if self.names.contains_key(name) {
      return Err(err(format!("name already exists: {name}")));
    }
    for i in 0..self.chunks.len() {
      let off = align_up(self.used[i], ALIGN);
      if off + bytes <= self.chunks[i].len() {
        self.used[i] = off + bytes;
        self.names.insert(
          name.to_string(),
          Region {
            chunk: i,
            off,
            len: bytes,
          },
        );
        return Ok(unsafe { self.chunks[i].as_mut_ptr().add(off) });
      }
    }
    let size = bytes.max(self.chunk_size);
    let v = vec![0u8; size];
    let ptr = v.as_ptr() as *mut u8;
    let i = self.chunks.len();
    self.chunks.push(v);
    self.used.push(bytes);
    self.names.insert(
      name.to_string(),
      Region {
        chunk: i,
        off: 0,
        len: bytes,
      },
    );
    Ok(ptr)
  }

  fn region(&self, name: &str) -> Result<(usize, *mut u8)> {
    match self.names.get(name) {
      Some(r) => Ok((
        r.len,
        unsafe { self.chunks[r.chunk].as_ptr().add(r.off) as *mut u8 },
      )),
      None => Err(err(format!("name not found: {name}"))),
    }
  }

  fn keys(&self) -> Vec<String> {
    let mut v: Vec<String> = self.names.keys().cloned().collect();
    v.sort();
    v
  }
}

// ---------------------------------------------------------------------------
// mmap
// ---------------------------------------------------------------------------

impl Map {
  fn open(path: &str, size: Option<usize>) -> Result<Self> {
    let mut file = OpenOptions::new()
      .read(true)
      .write(true)
      .create(true)
      .open(path)
      .map_err(|e| err(format!("open {path}: {e}")))?;

    let mut len = file.metadata().map_err(|e| err(e.to_string()))?.len() as usize;
    let mut magic = [0u8; 4];
    let valid = len >= HEADER
      && file.read_exact(&mut magic).is_ok()
      && u32::from_le_bytes(magic) == MAGIC;

    if !valid {
      let want = match size {
        Some(s) if s >= HEADER => s,
        Some(_) => HEADER,
        None => {
          return Err(err(
            "file is new or not a memex file; pass a size to create it",
          ))
        }
      };
      file.set_len(want as u64).map_err(|e| err(e.to_string()))?;
      len = want;
      unsafe {
        let mut mmap = memmap2::MmapMut::map_mut(&file).map_err(|e| err(e.to_string()))?;
        let base = mmap.as_mut_ptr();
        ptr::write_bytes(base, 0, HEADER);
        wr_u32(base, 0, MAGIC);
        let mut v = [0u8; 2];
        v.copy_from_slice(&VERSION.to_le_bytes());
        ptr::copy_nonoverlapping(v.as_ptr(), base.add(4), 2);
      }
      file.sync_all().map_err(|e| err(e.to_string()))?;
    } else if let Some(s) = size {
      if s > len {
        return Err(err(format!(
          "file already exists with {len} bytes, refused to shrink/grow to {s}"
        )));
      }
    }

    if len <= HEADER {
      return Err(err("file has no data area"));
    }
    let mmap = unsafe { memmap2::MmapMut::map_mut(&file) }.map_err(|e| err(e.to_string()))?;
    Ok(Self {
      mmap,
      file,
      cap: len - HEADER,
    })
  }

  fn alloc(&mut self, name: &str, bytes: usize) -> Result<*mut u8> {
    check_name(name)?;
    if bytes == 0 {
      return Err(err("bytes must be > 0"));
    }
    fs2::FileExt::lock_exclusive(&self.file).map_err(|e| err(e.to_string()))?;
    let r = self.alloc_locked(name, bytes);
    let _ = fs2::FileExt::unlock(&self.file);
    r
  }

  fn alloc_locked(&mut self, name: &str, bytes: usize) -> Result<*mut u8> {
    let base = self.mmap.as_mut_ptr();
    unsafe {
      let used = rd_u64(base, 8) as usize;
      let count = rd_u32(base, 16) as usize;
      if count >= MAX_ENTRIES {
        return Err(err(format!("entry table full (max {MAX_ENTRIES})")));
      }
      if find_entry(base, count, name).is_some() {
        return Err(err(format!("name already exists: {name}")));
      }
      let off = align_up(used, ALIGN);
      if off + bytes > self.cap {
        return Err(err(format!(
          "out of shared memory: need {} bytes, {} left",
          bytes,
          self.cap.saturating_sub(off)
        )));
      }
      write_entry(base, count, name, off, bytes);
      wr_u64(base, 8, (off + bytes) as u64);
      wr_u32(base, 16, (count + 1) as u32);
      Ok(base.add(HEADER + off))
    }
  }

  fn get(&self, name: &str) -> Result<*mut u8> {
    let base = self.mmap.as_ptr();
    unsafe {
      let count = rd_u32(base, 16) as usize;
      match find_entry(base, count.min(MAX_ENTRIES), name) {
        Some((off, _len)) => Ok(base.add(HEADER + off) as *mut u8),
        None => Err(err(format!("name not found: {name}"))),
      }
    }
  }

  fn drop_name(&mut self, name: &str) -> Result<()> {
    fs2::FileExt::lock_exclusive(&self.file).map_err(|e| err(e.to_string()))?;
    let r = (|| -> Result<()> {
      let base = self.mmap.as_mut_ptr();
      unsafe {
        let count = rd_u32(base, 16) as usize;
        let mut idx = None;
        for i in 0..count.min(MAX_ENTRIES) {
          if entry_name(base, i) == name {
            idx = Some(i);
            break;
          }
        }
        let idx = match idx {
          Some(i) => i,
          None => return Err(err(format!("name not found: {name}"))),
        };
        for i in idx..count - 1 {
          let src = base.add(ENTRIES_OFF + (i + 1) * ENTRY_SIZE);
          let dst = base.add(ENTRIES_OFF + i * ENTRY_SIZE);
          ptr::copy_nonoverlapping(src, dst, ENTRY_SIZE);
        }
        let last = base.add(ENTRIES_OFF + (count - 1) * ENTRY_SIZE);
        ptr::write_bytes(last, 0, ENTRY_SIZE);
        wr_u32(base, 16, (count - 1) as u32);
      }
      Ok(())
    })();
    let _ = fs2::FileExt::unlock(&self.file);
    r
  }

  fn keys(&self) -> Vec<String> {
    let base = self.mmap.as_ptr();
    unsafe {
      let count = (rd_u32(base, 16) as usize).min(MAX_ENTRIES);
      let mut v: Vec<String> = (0..count).map(|i| entry_name(base, i)).collect();
      v.sort();
      v
    }
  }
}

impl Space {
  fn lock(&self) -> Result<MutexGuard<'_, Option<Body>>> {
    self.body.lock().map_err(|_| err("space mutex poisoned"))
  }
}

#[napi]
impl Space {
  /// Allocate `bytes` under `name`, returning a zero-copy writable ArrayBuffer.
  /// The name must be unique within the space.
  #[napi]
  pub fn alloc(&self, env: Env, name: String, bytes: f64) -> Result<JsArrayBuffer> {
    let len = to_len(bytes)?;
    let p = {
      let mut guard = self.lock()?;
      match guard.as_mut().ok_or_else(closed)? {
        Body::Heap(h) => h.alloc(&name, len)?,
        Body::Map(m) => m.alloc(&name, len)?,
      }
    };
    // Safety: `p` is pool memory that stays valid until `close()`.
    unsafe { env.create_arraybuffer_with_borrowed_data(p, len, (), |_, _| {}) }.map(|v| v.value)
  }

  /// Zero-copy view of a previously allocated region.
  #[napi]
  pub fn get(&self, env: Env, name: String) -> Result<JsArrayBuffer> {
    let (len, p) = {
      let guard = self.lock()?;
      match guard.as_ref().ok_or_else(closed)? {
        Body::Heap(h) => h.region(&name)?,
        Body::Map(m) => {
          let p = m.get(&name)?;
          let base = m.mmap.as_ptr();
          let count = unsafe { (rd_u32(base, 16) as usize).min(MAX_ENTRIES) };
          let (_, len) = unsafe { find_entry(base, count, &name) }
            .ok_or_else(|| err(format!("name not found: {name}")))?;
          (len, p)
        }
      }
    };
    unsafe { env.create_arraybuffer_with_borrowed_data(p, len, (), |_, _| {}) }.map(|v| v.value)
  }

  /// Remove the name. Heap bytes are reclaimed only at `close()`.
  #[napi]
  pub fn drop(&self, name: String) -> Result<()> {
    let mut guard = self.lock()?;
    match guard.as_mut().ok_or_else(closed)? {
      Body::Heap(h) => {
        if h.names.remove(&name).is_none() {
          return Err(err(format!("name not found: {name}")));
        }
        Ok(())
      }
      Body::Map(m) => m.drop_name(&name),
    }
  }

  /// All live names, sorted.
  #[napi]
  pub fn keys(&self) -> Result<Vec<String>> {
    let guard = self.lock()?;
    match guard.as_ref().ok_or_else(closed)? {
      Body::Heap(h) => Ok(h.keys()),
      Body::Map(m) => Ok(m.keys()),
    }
  }

  /// Release the pool. All buffers previously returned by `alloc`/`get`
  /// become invalid after this call.
  #[napi]
  pub fn close(&self) -> Result<()> {
    let mut guard = self.lock()?;
    if let Some(body) = guard.take() {
      if let Body::Map(m) = body {
        let _ = m.mmap.flush();
      }
    }
    Ok(())
  }
}

#[napi]
pub fn open(path: Option<String>, size: Option<f64>) -> Result<Space> {
  let body = match path {
    None => Body::Heap(Heap::new(size.map(|s| s as usize).unwrap_or(DEFAULT_CHUNK))),
    Some(p) => {
      let path = Path::new(&p);
      Body::Map(Map::open(
        path.to_str().ok_or_else(|| err("path must be UTF-8"))?,
        size.map(|s| s as usize),
      )?)
    }
  };
  Ok(Space {
    body: Mutex::new(Some(body)),
  })
}
