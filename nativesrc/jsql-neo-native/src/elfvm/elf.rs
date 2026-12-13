//! 最小 ELF64 容器：一个 `PT_LOAD`（R|X）+ 紧跟头部的自定义字节码载荷。
//!
//! 文件布局（全部小端）：
//! ```text
//! 0x00  Elf64_Ehdr        64B   e_type = ET_EXEC
//! 0x40  Elf64_Phdr        56B   PT_LOAD, p_offset = 0, p_flags = R|X
//! 0x78  payload header    16B   "ELFV" | ver u16 | flags u16 | code_len u32 | entry u32
//! 0x88  code bytes        ..    字节码，直接来自文件，不做复制
//! ```
//! 载荷整体被 `PT_LOAD` 覆盖，所以 mmap 之后整段可读。

use std::fs::File;
use std::io;
use std::ops::Range;
use std::path::Path;

use memmap2::Mmap;

pub const EHDR_SIZE: usize = 64;
pub const PHDR_SIZE: usize = 56;
pub const PAYLOAD_HDR_SIZE: usize = 16;
pub const CODE_OFFSET: usize = EHDR_SIZE + PHDR_SIZE + PAYLOAD_HDR_SIZE; // 0x88
pub const PAYLOAD_MAGIC: [u8; 4] = *b"ELFV";

#[derive(Debug)]
pub struct ElfError(pub &'static str);

impl std::fmt::Display for ElfError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "elf error: {}", self.0)
    }
}

impl std::error::Error for ElfError {}

#[derive(Clone, Copy, Debug)]
pub struct Code<'a> {
    pub bytes: &'a [u8],
    pub entry: u32,
}

fn get_u16(buf: &[u8], at: usize) -> u16 {
    u16::from_le_bytes([buf[at], buf[at + 1]])
}

fn get_u32(buf: &[u8], at: usize) -> u32 {
    u32::from_le_bytes([buf[at], buf[at + 1], buf[at + 2], buf[at + 3]])
}

fn get_u64(buf: &[u8], at: usize) -> u64 {
    let mut b = [0u8; 8];
    b.copy_from_slice(&buf[at..at + 8]);
    u64::from_le_bytes(b)
}

/// 校验头部并切出零拷贝的代码视图。
pub fn parse(bytes: &[u8]) -> Result<Code<'_>, ElfError> {
    if bytes.len() < CODE_OFFSET {
        return Err(ElfError("file too small"));
    }
    if &bytes[0..4] != b"\x7fELF" {
        return Err(ElfError("bad ELF magic"));
    }
    if bytes[4] != 2 || bytes[5] != 1 {
        return Err(ElfError("not ELF64 little-endian"));
    }
    if get_u16(bytes, 16) != 2 {
        return Err(ElfError("not ET_EXEC"));
    }
    if get_u16(bytes, 56) != 1 {
        return Err(ElfError("expected exactly one program header"));
    }
    let p = EHDR_SIZE;
    if get_u32(bytes, p) != 1 {
        return Err(ElfError("first program header is not PT_LOAD"));
    }
    if get_u64(bytes, p + 8) != 0 {
        return Err(ElfError("PT_LOAD must start at file offset 0"));
    }
    if get_u64(bytes, p + 32) as usize > bytes.len() {
        return Err(ElfError("PT_LOAD larger than file"));
    }
    let h = EHDR_SIZE + PHDR_SIZE;
    if bytes[h..h + 4] != PAYLOAD_MAGIC {
        return Err(ElfError("bad payload magic"));
    }
    if get_u16(bytes, h + 4) != 1 {
        return Err(ElfError("unsupported payload version"));
    }
    let len = get_u32(bytes, h + 8) as usize;
    let entry = get_u32(bytes, h + 12);
    let end = CODE_OFFSET
        .checked_add(len)
        .ok_or(ElfError("code length overflow"))?;
    if end > bytes.len() {
        return Err(ElfError("code length exceeds file"));
    }
    let code = &bytes[CODE_OFFSET..end];
    if code.is_empty() {
        return Err(ElfError("empty code"));
    }
    if entry as usize >= code.len() {
        return Err(ElfError("entry outside code"));
    }
    Ok(Code { bytes: code, entry })
}

/// mmap 之后直接执行，不把代码复制进堆。
pub struct Mapped {
    mmap: Mmap,
    range: Range<usize>,
    pub entry: u32,
}

impl Mapped {
    pub fn open(path: impl AsRef<Path>) -> io::Result<Mapped> {
        let file = File::open(path)?;
        let mmap = unsafe { Mmap::map(&file)? };
        let code = parse(&mmap).map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e.0))?;
        let start = CODE_OFFSET;
        Ok(Mapped {
            range: start..start + code.bytes.len(),
            entry: code.entry,
            mmap,
        })
    }

    pub fn code(&self) -> &[u8] {
        &self.mmap[self.range.clone()]
    }
}
