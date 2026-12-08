// HybridEngine — Redis 式存储引擎（内存缓存 + 异步刷盘 + LRU 驱逐 + 惰性加载）
// 模式:
//   - store_dir = None     → 纯内存（等同 MemoryEngine）
//   - store_dir = Some(..) → hybrid/disk：写内存并标记脏表，flush_dirty() 增量落盘；
//     表被 evict() 驱逐后，下一次访问自动从磁盘惰性加载

use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

use crate::engine::{validate_table_name, Engine, FieldValue, MemoryEngine, Table};
use crate::types::{FieldSchema, TableDefinition};
use serde::{Deserialize, Serialize};

#[derive(Clone, Serialize, Deserialize)]
struct TableMeta {
    file: String,
    #[serde(with = "crate::types::schema_order_preserving")]
    schema: Vec<(String, FieldSchema)>,
}

pub struct HybridEngine {
    mem: RefCell<MemoryEngine>,
    store_dir: Option<PathBuf>,
    meta: RefCell<HashMap<String, TableMeta>>,
    dirty: RefCell<HashSet<String>>,
    last_access: RefCell<HashMap<String, u64>>,
}

/// 列式插入的单个列：values 指向零拷贝的宿主内存（vmemex / TypedArray）。
/// `Str` 的 values 是 `(row_count + 1)` 个小端 u32 偏移，blob 是拼接后的 UTF-8。
#[derive(Clone, Copy)]
pub struct ColumnInput<'a> {
    pub name: &'a str,
    pub kind: ColumnKind,
    pub values: &'a [u8],
    pub blob: Option<&'a [u8]>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum ColumnKind {
    I8,
    U8,
    I16,
    U16,
    I32,
    U32,
    F32,
    F64,
    I64,
    Bool,
    Str,
}

impl ColumnKind {
    pub fn parse(s: &str) -> Option<Self> {
        Some(match s {
            "i8" => ColumnKind::I8,
            "u8" => ColumnKind::U8,
            "i16" => ColumnKind::I16,
            "u16" => ColumnKind::U16,
            "i32" => ColumnKind::I32,
            "u32" => ColumnKind::U32,
            "f32" => ColumnKind::F32,
            "f64" => ColumnKind::F64,
            "i64" => ColumnKind::I64,
            "bool" => ColumnKind::Bool,
            "str" => ColumnKind::Str,
            _ => return None,
        })
    }
}

fn read_cell(c: &ColumnInput<'_>, r: usize) -> Result<FieldValue, String> {
    let v = c.values;
    let fv = match c.kind {
        ColumnKind::I8 => FieldValue::Int(v[r] as i8 as i64),
        ColumnKind::U8 => FieldValue::Int(v[r] as i64),
        ColumnKind::Bool => FieldValue::Bool(v[r] != 0),
        ColumnKind::I16 => {
            let o = r * 2;
            FieldValue::Int(i16::from_le_bytes([v[o], v[o + 1]]) as i64)
        }
        ColumnKind::U16 => {
            let o = r * 2;
            FieldValue::Int(u16::from_le_bytes([v[o], v[o + 1]]) as i64)
        }
        ColumnKind::I32 => {
            let o = r * 4;
            FieldValue::Int(i32::from_le_bytes([v[o], v[o + 1], v[o + 2], v[o + 3]]) as i64)
        }
        ColumnKind::U32 => {
            let o = r * 4;
            FieldValue::Int(u32::from_le_bytes([v[o], v[o + 1], v[o + 2], v[o + 3]]) as i64)
        }
        ColumnKind::F32 => {
            let o = r * 4;
            FieldValue::Float(f32::from_le_bytes([v[o], v[o + 1], v[o + 2], v[o + 3]]) as f64)
        }
        ColumnKind::F64 => {
            let o = r * 8;
            FieldValue::Float(f64::from_le_bytes([
                v[o], v[o + 1], v[o + 2], v[o + 3], v[o + 4], v[o + 5], v[o + 6], v[o + 7],
            ]))
        }
        ColumnKind::I64 => {
            let o = r * 8;
            FieldValue::Int(i64::from_le_bytes([
                v[o], v[o + 1], v[o + 2], v[o + 3], v[o + 4], v[o + 5], v[o + 6], v[o + 7],
            ]))
        }
        ColumnKind::Str => {
            let o = r * 4;
            let a = u32::from_le_bytes([v[o], v[o + 1], v[o + 2], v[o + 3]]) as usize;
            let b = u32::from_le_bytes([v[o + 4], v[o + 5], v[o + 6], v[o + 7]]) as usize;
            let blob = c.blob.ok_or_else(|| "str column requires a blob buffer".to_string())?;
            let s = std::str::from_utf8(&blob[a..b]).map_err(|_| "bad utf8 in string column")?;
            FieldValue::String(s.to_string())
        }
    };
    Ok(fv)
}


fn now_millis() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn table_file_name(name: &str) -> String {
    let mut out = String::with_capacity(name.len() + 5);
    for c in name.chars() {
        if c.is_ascii_alphanumeric() || c == '_' || c == '-' || c == '.' {
            out.push(c);
        } else {
            out.push('_');
        }
    }
    out.push_str(".jsql.json");
    out
}

impl HybridEngine {
    pub fn new() -> Self {
        Self {
            mem: RefCell::new(MemoryEngine::new()),
            store_dir: None,
            meta: RefCell::new(HashMap::new()),
            dirty: RefCell::new(HashSet::new()),
            last_access: RefCell::new(HashMap::new()),
        }
    }

    /// 打开磁盘存储目录（mode: 'hybrid' | 'disk' | 'memory'；memory 或空目录忽略）
    ///
    /// 注意（6.3.4）：这里仍然会重置引擎状态，但语义已改变 ——
    /// 以前全进程只有一个引擎，`open(dirB)` 会把 `open(dirA)` 的表全部清空，
    /// 导致同进程无法持有两个独立数据库。现在每个 JS `Database` 实例有独立的
    /// 引擎句柄，`open()` 只重置自己那一份。
    ///
    /// 但对**同一个句柄**重复 open 不同目录仍会丢弃上一个目录的内存表，
    /// 因此调用方（native_client.js）应为每个 Database 分配独立句柄。
    pub fn open(&mut self, dir: &str, mode: &str) -> Result<(), String> {
        self.mem.borrow_mut().clear();
        self.meta.borrow_mut().clear();
        self.dirty.borrow_mut().clear();
        self.last_access.borrow_mut().clear();
        if dir.is_empty() || mode == "memory" {
            self.store_dir = None;
            return Ok(());
        }
        let p = PathBuf::from(dir);
        fs::create_dir_all(&p).map_err(|e| format!("cannot create dir {}: {}", dir, e))?;
        let meta_path = p.join("meta.json");
        if meta_path.exists() {
            if let Ok(json) = fs::read_to_string(&meta_path) {
                if let Ok(parsed) = serde_json::from_str::<serde_json::Value>(&json) {
                    if let Some(tables) = parsed.get("tables").and_then(|v| v.as_object()) {
                        let mut meta = HashMap::new();
                        for (name, tv) in tables {
                            let tm: TableMeta = serde_json::from_value(tv.clone()).unwrap_or_else(|_| TableMeta {
                                file: table_file_name(name),
                                schema: Vec::new(),
                            });
                            meta.insert(name.clone(), tm);
                        }
                        self.meta = RefCell::new(meta);
                    }
                }
            }
        }
        self.store_dir = Some(p);
        Ok(())
    }

    pub fn close(&mut self) {
        if self.store_dir.is_none() { return; }
        self.flush_dirty();
        self.save_meta();
    }

    /// 磁盘上的表 schema（供 napi/Node 层获取已落盘表结构）
    pub fn table_schema(&self, name: &str) -> Option<Vec<(String, FieldSchema)>> {
        self.meta.borrow().get(name).map(|m| m.schema.clone())
    }

    /// 当前驻留内存的表数量（供 evict 剩余量统计）
    pub fn mem_count(&self) -> usize {
        self.mem.borrow().tables.len()
    }

    fn table_path(&self, name: &str, file: &str) -> PathBuf {
        self.store_dir.as_ref().map(|d| d.join(file)).unwrap_or_else(|| PathBuf::from(file))
    }

    fn save_meta(&self) {
        let dir = match &self.store_dir { Some(d) => d, None => return };
        let mut tables = serde_json::Map::new();
        for (name, tm) in self.meta.borrow().iter() {
            let mut sv = serde_json::Map::new();
            for (k, fs) in &tm.schema {
                if let Ok(fv) = serde_json::to_value(fs) {
                    sv.insert(k.clone(), fv);
                }
            }
            let mut tv = serde_json::Map::new();
            tv.insert("file".into(), serde_json::Value::String(tm.file.clone()));
            tv.insert("schema".into(), serde_json::Value::Object(sv));
            tables.insert(name.clone(), serde_json::Value::Object(tv));
        }
        let doc = serde_json::json!({ "version": 1, "tables": tables });
        let tmp = dir.join("meta.json.tmp");
        if fs::write(&tmp, serde_json::to_string_pretty(&doc).unwrap_or_default()).is_ok() {
            let _ = fs::rename(&tmp, dir.join("meta.json"));
        }
    }

    fn touch(&self, name: &str) {
        self.last_access.borrow_mut().insert(name.to_string(), now_millis());
    }

    /// 惰性加载：表不在内存但从磁盘存在 → 读文件重建
    pub fn ensure_table(&self, name: &str) {
        if self.mem.borrow().tables.contains_key(name) { return; }
        if self.store_dir.is_none() { return; }
        let tm = self.meta.borrow().get(name).cloned();
        let Some(tm) = tm else { return };
        let path = self.table_path(name, &tm.file);
        let Ok(json) = fs::read_to_string(&path) else { return };
        let mut t = Table::new(name.to_string(), &tm.schema);
        if t.import_from_json(&json).is_err() { return; }
        self.mem.borrow_mut().tables.insert(name.to_string(), t);
        self.touch(name);
    }

    fn mark_dirty(&self, name: &str) {
        self.touch(name);
        self.dirty.borrow_mut().insert(name.to_string());
    }

    /// 把单个表写盘（原子：tmp + rename）
    pub fn flush_table(&self, name: &str) -> Result<(), String> {
        self.flush_table_inner(name)?;
        self.save_meta();
        Ok(())
    }

    /// 写盘但不落 meta.json —— 批量 flush 时由调用方统一写一次，避免 N 次 meta 写放大
    fn flush_table_inner(&self, name: &str) -> Result<(), String> {
        if self.store_dir.is_none() { return Ok(()); }
        let json = {
            let mem = self.mem.borrow();
            let t = mem.tables.get(name).ok_or_else(|| format!("table '{}' not found", name))?;
            t.export_all()
        };
        let file = {
            let mut meta = self.meta.borrow_mut();
            if let Some(tm) = meta.get_mut(name) {
                tm.file.clone()
            } else {
                let f = table_file_name(name);
                let schema = {
                    let mem = self.mem.borrow();
                    mem.tables.get(name)
                        .map(|t| t.field_order.iter()
                            .filter_map(|n| t.schema.get(n).map(|fs| (n.clone(), fs.clone())))
                            .collect())
                        .unwrap_or_default()
                };
                meta.insert(name.to_string(), TableMeta { file: f.clone(), schema });
                f
            }
        };
        let dir = match &self.store_dir { Some(d) => d, None => return Ok(()) };
        let tmp = dir.join(format!("{}.tmp", file));
        fs::write(&tmp, json).map_err(|e| format!("write {}: {}", tmp.display(), e))?;
        let final_path = self.table_path(name, &file);
        fs::rename(&tmp, &final_path).map_err(|e| format!("rename {}: {}", final_path.display(), e))?;
        Ok(())
    }

    /// 增量落盘所有脏表
    pub fn flush_dirty(&self) -> Result<usize, String> {
        if self.store_dir.is_none() { return Ok(0); }
        let names: Vec<String> = self.dirty.borrow().iter().cloned().collect();
        if names.is_empty() { return Ok(0); }
        let mut flushed = 0;
        for name in &names {
            if self.flush_table_inner(name).is_ok() {
                self.dirty.borrow_mut().remove(name);
                flushed += 1;
            }
        }
        self.save_meta();
        Ok(flushed)
    }

    /// LRU 驱逐一个最冷已落盘表（返回被驱逐的表名）
    pub fn evict_one(&self) -> Option<String> {
        let victim = {
            let mem = self.mem.borrow();
            let dirty = self.dirty.borrow();
            let meta = self.meta.borrow();
            let access = self.last_access.borrow();
            let mut best: Option<(u64, &str)> = None;
            for name in mem.tables.keys() {
                if dirty.contains(name) || !meta.contains_key(name) { continue; }
                let ts = access.get(name).copied().unwrap_or(0);
                if best.map_or(true, |(bts, _)| ts < bts) {
                    best = Some((ts, name.as_str()));
                }
            }
            best.map(|(_, n)| n.to_string())
        };
        if let Some(ref v) = victim {
            self.mem.borrow_mut().tables.remove(v);
        }
        victim
    }

    /// 批量二进制插入（native_client encodeBatch 格式），兼容原 jsql_insert_buf 性能路径
    pub fn insert_buf(&self, table: &str, buf: &[u8]) -> Result<Vec<u64>, String> {
        self.ensure_table(table);
        let mut mem = self.mem.borrow_mut();
        let t = mem.tables.get_mut(table).ok_or_else(|| format!("table '{}' not found", table))?;
        if buf.is_empty() { return Err("empty data".to_string()); }

        let mut off = 0usize;
        let n_fields = buf[off] as usize; off += 1;
        if n_fields == 0 || off + n_fields * 2 > buf.len() { return Err("invalid header".to_string()); }

        let mut field_names = Vec::with_capacity(n_fields);
        for _ in 0..n_fields {
            let name_len = buf[off] as usize; off += 1;
            if off + name_len > buf.len() { return Err("truncated header".to_string()); }
            let name = std::str::from_utf8(&buf[off..off + name_len]).map_err(|_| "bad field name")?.to_string();
            off += name_len;
            field_names.push(name);
        }

        if off + 4 > buf.len() { return Err("truncated".to_string()); }
        let row_count = u32::from_le_bytes([buf[off], buf[off+1], buf[off+2], buf[off+3]]) as usize;
        off += 4;
        if row_count == 0 { return Ok(Vec::new()); }

        let mut parse_fv = |off: &mut usize| -> Result<crate::engine::FieldValue, String> {
            if *off >= buf.len() { return Err("truncated row".into()); }
            let tag = buf[*off]; *off += 1;
            let fv = match tag {
                0 => crate::engine::FieldValue::Null,
                1 => {
                    if *off + 8 > buf.len() { return Err("truncated int".into()); }
                    let n = i64::from_le_bytes([buf[*off], buf[*off+1], buf[*off+2], buf[*off+3], buf[*off+4], buf[*off+5], buf[*off+6], buf[*off+7]]);
                    *off += 8;
                    crate::engine::FieldValue::Int(n)
                }
                2 => {
                    if *off + 8 > buf.len() { return Err("truncated float".into()); }
                    let n = f64::from_le_bytes([buf[*off], buf[*off+1], buf[*off+2], buf[*off+3], buf[*off+4], buf[*off+5], buf[*off+6], buf[*off+7]]);
                    *off += 8;
                    crate::engine::FieldValue::Float(n)
                }
                3 => {
                    if *off + 4 > buf.len() { return Err("truncated len".into()); }
                    let len = u32::from_le_bytes([buf[*off], buf[*off+1], buf[*off+2], buf[*off+3]]) as usize;
                    *off += 4;
                    if *off + len > buf.len() { return Err("truncated str".into()); }
                    let s = std::str::from_utf8(&buf[*off..*off+len]).map_err(|_| "bad utf8")?.to_string();
                    *off += len;
                    crate::engine::FieldValue::String(s)
                }
                4 => {
                    if *off >= buf.len() { return Err("truncated bool".into()); }
                    let b = buf[*off] != 0; *off += 1;
                    crate::engine::FieldValue::Bool(b)
                }
                5 => {
                    if *off + 4 > buf.len() { return Err("truncated i32".into()); }
                    let n = i32::from_le_bytes([buf[*off], buf[*off+1], buf[*off+2], buf[*off+3]]) as i64;
                    *off += 4;
                    crate::engine::FieldValue::Int(n)
                }
                _ => crate::engine::FieldValue::Null,
            };
            Ok(fv)
        };

        // 扁平存放：整批只分配一次，避免 100 万行时 100 万个内层 Vec 分配。
        let mut flat: Vec<crate::engine::FieldValue> = Vec::with_capacity(row_count * n_fields);
        for _ in 0..row_count {
            for _ in 0..n_fields { flat.push(parse_fv(&mut off)?); }
        }
        let ids = t.add_flat_vec_fv(&field_names, &mut flat, n_fields)?;
        drop(mem);
        self.mark_dirty(table);
        Ok(ids)
    }

    /// 列式批量插入：列数据直接来自 JS 的 TypedArray / vmemex 外部分配区，
    /// 不做 JSON 编码。逐行展开成扁平 FieldValue 后复用 add_flat_vec_fv。
    pub fn insert_columns(
        &self,
        table: &str,
        cols: &[ColumnInput<'_>],
        row_count: usize,
    ) -> Result<Vec<u64>, String> {
        if cols.is_empty() {
            return Err("empty columns".to_string());
        }
        if row_count == 0 {
            return Ok(Vec::new());
        }
        if row_count > (usize::MAX / 8) / cols.len() {
            return Err("row count too large".to_string());
        }
        self.ensure_table(table);
        let mut mem = self.mem.borrow_mut();
        let t = mem
            .tables
            .get_mut(table)
            .ok_or_else(|| format!("table '{}' not found", table))?;

        for c in cols {
            if c.name.is_empty() {
                return Err("column name must not be empty".to_string());
            }
            let need = match c.kind {
                ColumnKind::I8 | ColumnKind::U8 | ColumnKind::Bool => row_count,
                ColumnKind::I16 | ColumnKind::U16 => row_count * 2,
                ColumnKind::I32 | ColumnKind::U32 | ColumnKind::F32 => row_count * 4,
                ColumnKind::F64 | ColumnKind::I64 => row_count * 8,
                ColumnKind::Str => (row_count + 1) * 4,
            };
            if c.values.len() < need {
                return Err(format!(
                    "column '{}' truncated: need {} bytes, got {}",
                    c.name,
                    need,
                    c.values.len()
                ));
            }
            if c.kind == ColumnKind::Str {
                let blob = c
                    .blob
                    .ok_or_else(|| format!("column '{}' requires a blob buffer", c.name))?;
                let mut prev = 0usize;
                for i in 0..=row_count {
                    let o = i * 4;
                    let cur = u32::from_le_bytes([
                        c.values[o],
                        c.values[o + 1],
                        c.values[o + 2],
                        c.values[o + 3],
                    ]) as usize;
                    if cur < prev || cur > blob.len() {
                        return Err(format!("column '{}' has invalid offsets", c.name));
                    }
                    prev = cur;
                }
            }
        }

        let names: Vec<String> = cols.iter().map(|c| c.name.to_string()).collect();
        let mut flat: Vec<FieldValue> = Vec::with_capacity(row_count * cols.len());
        for r in 0..row_count {
            for c in cols {
                flat.push(read_cell(c, r)?);
            }
        }
        let ids = t.add_flat_vec_fv(&names, &mut flat, cols.len())?;
        drop(mem);
        self.mark_dirty(table);
        Ok(ids)
    }
}

impl Default for HybridEngine {
    fn default() -> Self { Self::new() }
}

impl Engine for HybridEngine {
    fn create_table(&mut self, def: TableDefinition) -> Result<(), String> {
        validate_table_name(&def.name)?;
        if self.mem.borrow().tables.contains_key(&def.name) || self.meta.borrow().contains_key(&def.name) {
            return Err(format!("table '{}' already exists", def.name));
        }
        self.mem.borrow_mut().create_table(def.clone())?;
        if self.store_dir.is_some() {
            let file = table_file_name(&def.name);
            self.meta.borrow_mut().insert(def.name.clone(), TableMeta { file, schema: def.schema });
            self.save_meta();
        }
        Ok(())
    }

    fn add_column(&mut self, table: &str, name: &str, fs: FieldSchema) -> Result<(), String> {
        // 先更新内存表结构（含已有行回填），再同步持久化元数据中的 schema。
        self.mem.borrow_mut().add_column(table, name, fs.clone())?;
        let dirty = {
            if let Some(tm) = self.meta.borrow_mut().get_mut(table) {
                if !tm.schema.iter().any(|(n, _)| n == name) {
                    tm.schema.push((name.to_string(), fs));
                }
                true
            } else {
                false
            }
        };
        // save_meta 内部会再次 borrow meta，必须在上面的 borrow_mut 作用域结束
        // 后再调用，否则 disk 模式下 RefCell 双重借用 panic（issue #22 附带修复）。
        if self.store_dir.is_some() {
            self.save_meta();
        }
        if dirty {
            self.mark_dirty(table);
        }
        Ok(())
    }

    fn drop_table(&mut self, name: &str) -> Result<(), String> {
        let in_mem = self.mem.borrow().tables.contains_key(name);
        let in_meta = self.meta.borrow().contains_key(name);
        if !in_mem && !in_meta { return Err(format!("table '{}' not found", name)); }
        if self.store_dir.is_some() {
            if let Some(tm) = self.meta.borrow().get(name) {
                let p = self.table_path(name, &tm.file);
                let _ = fs::remove_file(&p);
            }
            self.meta.borrow_mut().remove(name);
            self.dirty.borrow_mut().remove(name);
            self.save_meta();
        }
        if in_mem { self.mem.borrow_mut().drop_table(name)?; }
        Ok(())
    }

    fn has_table(&self, name: &str) -> bool {
        self.mem.borrow().tables.contains_key(name) || self.meta.borrow().contains_key(name)
    }

    fn list_tables(&self) -> Vec<String> {
        let mut names: HashSet<String> = self.mem.borrow().tables.keys().cloned().collect();
        names.extend(self.meta.borrow().keys().cloned());
        let mut v: Vec<String> = names.into_iter().collect();
        v.sort();
        v
    }

    fn insert(&mut self, table: &str, fields_batch: Vec<HashMap<String, serde_json::Value>>) -> Result<Vec<u64>, String> {
        self.ensure_table(table);
        let ids = self.mem.borrow_mut().insert(table, fields_batch)?;
        self.mark_dirty(table);
        Ok(ids)
    }

    fn find_by_id(&self, table: &str, id: u64) -> Result<Option<crate::types::Row>, String> {
        self.ensure_table(table);
        let r = self.mem.borrow().find_by_id(table, id);
        if r.is_ok() { self.touch(table); }
        r
    }

    fn find_by_id_json(&self, table: &str, id: u64) -> Result<Option<String>, String> {
        self.ensure_table(table);
        let r = self.mem.borrow().find_by_id_json(table, id);
        if r.is_ok() { self.touch(table); }
        r
    }

    fn find_by_ids_json(&self, table: &str, ids: &[u64]) -> Result<String, String> {
        self.ensure_table(table);
        let r = self.mem.borrow().find_by_ids_json(table, ids);
        if r.is_ok() { self.touch(table); }
        r
    }

    fn find(&self, table: &str, filter: &Option<HashMap<String, serde_json::Value>>,
            limit: Option<usize>, offset: Option<usize>,
            cursor: Option<String>,
            order_by: &Option<String>, order: &Option<String>) -> Result<(Vec<crate::types::Row>, Option<String>, bool), String> {
        self.ensure_table(table);
        let r = self.mem.borrow().find(table, filter, limit, offset, cursor, order_by, order);
        if r.is_ok() { self.touch(table); }
        r
    }

    fn find_json(&self, table: &str, filter: &Option<HashMap<String, serde_json::Value>>,
                 limit: Option<usize>, offset: Option<usize>,
                 cursor: Option<String>,
                 order_by: &Option<String>, order: &Option<String>) -> Result<(String, Option<String>, bool), String> {
        self.ensure_table(table);
        let r = self.mem.borrow().find_json(table, filter, limit, offset, cursor, order_by, order);
        if r.is_ok() { self.touch(table); }
        r
    }

    fn count(&self, table: &str) -> Result<usize, String> {
        self.ensure_table(table);
        let r = self.mem.borrow().count(table);
        if r.is_ok() { self.touch(table); }
        r
    }

    fn aggregate(&self, table: &str, op: &str, field: &str) -> Result<String, String> {
        self.ensure_table(table);
        let r = self.mem.borrow().aggregate(table, op, field);
        if r.is_ok() { self.touch(table); }
        r
    }

    fn update_by_id(&mut self, table: &str, id: u64, data: HashMap<String, serde_json::Value>) -> Result<bool, String> {
        self.ensure_table(table);
        let r = self.mem.borrow_mut().update_by_id(table, id, data)?;
        if r { self.mark_dirty(table); }
        Ok(r)
    }

    fn update_by_ids(&mut self, table: &str, batch: Vec<(u64, HashMap<String, serde_json::Value>)>) -> Result<usize, String> {
        self.ensure_table(table);
        let n = self.mem.borrow_mut().update_by_ids(table, batch)?;
        if n > 0 { self.mark_dirty(table); }
        Ok(n)
    }

    fn remove_by_id(&mut self, table: &str, id: u64) -> Result<bool, String> {
        self.ensure_table(table);
        let r = self.mem.borrow_mut().remove_by_id(table, id)?;
        if r { self.mark_dirty(table); }
        Ok(r)
    }

    fn remove_by_ids(&mut self, table: &str, ids: &[u64]) -> Result<usize, String> {
        self.ensure_table(table);
        let n = self.mem.borrow_mut().remove_by_ids(table, ids)?;
        if n > 0 { self.mark_dirty(table); }
        Ok(n)
    }

    fn update_by_filter(&mut self, table: &str, filter: &Option<HashMap<String, serde_json::Value>>,
                        data: HashMap<String, serde_json::Value>) -> Result<usize, String> {
        self.ensure_table(table);
        let n = self.mem.borrow_mut().update_by_filter(table, filter, data)?;
        if n > 0 { self.mark_dirty(table); }
        Ok(n)
    }

    fn remove_by_filter(&mut self, table: &str, filter: &Option<HashMap<String, serde_json::Value>>) -> Result<usize, String> {
        self.ensure_table(table);
        let n = self.mem.borrow_mut().remove_by_filter(table, filter)?;
        if n > 0 { self.mark_dirty(table); }
        Ok(n)
    }

    fn begin_tx(&mut self) -> Result<String, String> {
        self.mem.borrow_mut().begin_tx()
    }

    fn commit_tx(&mut self, tx_id: &str) -> Result<(), String> {
        self.mem.borrow_mut().commit_tx(tx_id)
    }

    fn rollback_tx(&mut self, tx_id: &str) -> Result<(), String> {
        self.mem.borrow_mut().rollback_tx(tx_id)
    }
}
