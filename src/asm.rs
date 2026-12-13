//! 极简汇编器：把助记符序列编成字节码，并解析标签为绝对偏移。

use std::collections::HashMap;

#[derive(Debug)]
pub struct AsmError(pub String);

pub struct Asm {
    buf: Vec<u8>,
    labels: HashMap<String, usize>,
    fixups: Vec<(usize, String)>,
}

impl Default for Asm {
    fn default() -> Self {
        Self::new()
    }
}

impl Asm {
    pub fn new() -> Self {
        Asm {
            buf: Vec::new(),
            labels: HashMap::new(),
            fixups: Vec::new(),
        }
    }

    pub fn pos(&self) -> usize {
        self.buf.len()
    }

    pub fn label(&mut self, name: &str) {
        self.labels.insert(name.to_string(), self.buf.len());
    }

    pub fn push(&mut self, v: i64) -> &mut Self {
        self.buf.push(0x01);
        self.buf.extend_from_slice(&v.to_le_bytes());
        self
    }

    pub fn dup(&mut self) -> &mut Self {
        self.buf.push(0x02);
        self
    }

    pub fn drop(&mut self) -> &mut Self {
        self.buf.push(0x03);
        self
    }

    pub fn op(&mut self, op: u8) -> &mut Self {
        self.buf.push(op);
        self
    }

    pub fn jmp(&mut self, label: &str) -> &mut Self {
        self.buf.push(0x10);
        self.fixup(label);
        self
    }

    pub fn jz(&mut self, label: &str) -> &mut Self {
        self.buf.push(0x11);
        self.fixup(label);
        self
    }

    pub fn jnz(&mut self, label: &str) -> &mut Self {
        self.buf.push(0x12);
        self.fixup(label);
        self
    }

    pub fn call(&mut self, label: &str, argc: u8) -> &mut Self {
        self.buf.push(0x13);
        self.fixup(label);
        self.buf.push(argc);
        self
    }

    pub fn ret(&mut self) -> &mut Self {
        self.buf.push(0x14);
        self
    }

    pub fn load(&mut self, slot: u16) -> &mut Self {
        self.buf.push(0x20);
        self.buf.extend_from_slice(&slot.to_le_bytes());
        self
    }

    pub fn store(&mut self, slot: u16) -> &mut Self {
        self.buf.push(0x21);
        self.buf.extend_from_slice(&slot.to_le_bytes());
        self
    }

    pub fn print(&mut self) -> &mut Self {
        self.buf.push(0x30);
        self
    }

    pub fn halt(&mut self) -> &mut Self {
        self.buf.push(0x00);
        self
    }

    fn fixup(&mut self, label: &str) {
        let at = self.buf.len();
        self.buf.extend_from_slice(&[0, 0, 0, 0]);
        self.fixups.push((at, label.to_string()));
    }

    pub fn finish(self) -> Result<Vec<u8>, AsmError> {
        let Asm {
            mut buf,
            labels,
            fixups,
        } = self;
        for (at, label) in fixups {
            let target = *labels
                .get(&label)
                .ok_or_else(|| AsmError(format!("undefined label: {label}")))?;
            buf[at..at + 4].copy_from_slice(&(target as u32).to_le_bytes());
        }
        Ok(buf)
    }
}
