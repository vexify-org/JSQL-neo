//! 最小 ELF64 容器：一个 `PT_LOAD`（R|X）+ 紧跟头部的自定义字节码载荷。
//!
//! 文件布局（全部小端）：
//! ```text
//! 0x00  Elf64_Ehdr        64B   e_type = ET_EXEC
//! 0x40  Elf64_Phdr        56B   PT_LOAD, p_offset = 0, p_flags = R|X
//! 0x78  payload header    16B   "ELFV" | ver u16 | flags u16 | code_len u32 | entry u32
//! 0x88  code bytes        ..    字节码，直接来自文件，不做复制
//! ```
//! 载荷整体被 `PT_LOAD` 覆盖，所以 mmap 之后整段可读、可执行（视内核策略）。

use std::fs::File;
use std::io;
use std::ops::Range;
use std::path::Path;

use memmap2::Mmap;

pub const EHDR_SIZE: usize = 64;
pub const PHDR_SIZE: usize = 56;
pub const PAYLOAD_HDR_SIZE: usize = 16;
pub const CODE_OFFSET: usize = EHDR_SIZE + PHDR_SIZE + PAYLOAD_HDR_SIZE; // 0x88
pub const LOAD_VADDR: u64 = 0x40_0000;
/// 自定义机器类型，避免 readelf 把它当成宿主 ISA 反汇编。
pub const MACHINE: u16 = 0xE1F0;
pub const PAYLOAD_MAGIC: [u8; 4] = *b"ELFV";

#[derive(Debug)]
pub struct ElfError(pub &'static str);

#[derive(Clone, Copy, Debug)]
pub struct Code<'a> {
    pub bytes: &'a [u8],
    pub entry: u32,
}

fn put_u16(buf: &mut [u8], at: usize, v: u16) {
    buf[at..at + 2].copy_from_slice(&v.to_le_bytes());
}

fn put_u32(buf: &mut [u8], at: usize, v: u32) {
    buf[at..at + 4].copy_from_slice(&v.to_le_bytes());
}

fn put_u64(buf: &mut [u8], at: usize, v: u64) {
    buf[at..at + 8].copy_from_slice(&v.to_le_bytes());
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

/// 生成一个可被 `readelf` / `file` 识别的 ELF64 可执行文件。
pub fn build(code: &[u8], entry: u32) -> Vec<u8> {
    let total = CODE_OFFSET + code.len();
    let mut buf = vec![0u8; total];

    // e_ident
    buf[0..4].copy_from_slice(b"\x7fELF");
    buf[4] = 2; // ELFCLASS64
    buf[5] = 1; // ELFDATA2LSB
    buf[6] = 1; // EV_CURRENT
    buf[7] = 0; // ELFOSABI_NONE

    put_u16(&mut buf, 16, 2); // e_type = ET_EXEC
    put_u16(&mut buf, 18, MACHINE); // e_machine
    put_u32(&mut buf, 20, 1); // e_version
    put_u64(&mut buf, 24, 0); // e_entry（VM 自己用载荷里的 entry）
    put_u64(&mut buf, 32, EHDR_SIZE as u64); // e_phoff
    put_u64(&mut buf, 40, 0); // e_shoff
    put_u32(&mut buf, 48, 0); // e_flags
    put_u16(&mut buf, 52, EHDR_SIZE as u16); // e_ehsize
    put_u16(&mut buf, 54, PHDR_SIZE as u16); // e_phentsize
    put_u16(&mut buf, 56, 1); // e_phnum
    put_u16(&mut buf, 58, 0); // e_shentsize
    put_u16(&mut buf, 60, 0); // e_shnum
    put_u16(&mut buf, 62, 0); // e_shstrndx

    // Phdr：PT_LOAD 覆盖整个文件，R|X
    let p = EHDR_SIZE;
    put_u32(&mut buf, p, 1); // p_type = PT_LOAD
    put_u32(&mut buf, p + 4, 5); // p_flags = PF_R | PF_X
    put_u64(&mut buf, p + 8, 0); // p_offset
    put_u64(&mut buf, p + 16, LOAD_VADDR); // p_vaddr
    put_u64(&mut buf, p + 24, LOAD_VADDR); // p_paddr
    put_u64(&mut buf, p + 32, total as u64); // p_filesz
    put_u64(&mut buf, p + 40, total as u64); // p_memsz
    put_u64(&mut buf, p + 48, 0x1000); // p_align

    // 载荷头
    let h = EHDR_SIZE + PHDR_SIZE;
    buf[h..h + 4].copy_from_slice(&PAYLOAD_MAGIC);
    put_u16(&mut buf, h + 4, 1); // version
    put_u16(&mut buf, h + 6, 0); // flags
    put_u32(&mut buf, h + 8, code.len() as u32);
    put_u32(&mut buf, h + 12, entry);

    buf[CODE_OFFSET..].copy_from_slice(code);
    buf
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
