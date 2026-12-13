//! 栈式字节码解释器。所有操作数走 i64，函数帧带独立局部变量槽。
//!
//! 指令编码（小端）：
//! ```text
//! 00 HALT                 01 PUSH i64
//! 02 DUP   03 DROP        04 ADD  05 SUB  06 MUL  07 DIV  08 MOD
//! 09 NEG   0a EQ  0b LT   0c LE
//! 10 JMP u32              11 JZ u32   12 JNZ u32
//! 13 CALL u32 argc u8     14 RET
//! 20 LOAD u16             21 STORE u16
//! 30 PRINT
//! ```

const MAX_STACK: usize = 1 << 20;
const MAX_FRAMES: usize = 10_000;

#[derive(Debug)]
pub struct VmError(pub String);

impl std::fmt::Display for VmError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "vm error: {}", self.0)
    }
}

impl std::error::Error for VmError {}

type R<T> = Result<T, VmError>;

fn err<T>(msg: impl Into<String>) -> R<T> {
    Err(VmError(msg.into()))
}

struct Frame {
    ret: usize,
    base: usize,
    locals: Vec<i64>,
}

fn read_u32(code: &[u8], pc: &mut usize) -> R<u32> {
    if *pc + 4 > code.len() {
        return err("truncated u32 operand");
    }
    let v = u32::from_le_bytes([code[*pc], code[*pc + 1], code[*pc + 2], code[*pc + 3]]);
    *pc += 4;
    Ok(v)
}

fn read_u16(code: &[u8], pc: &mut usize) -> R<u16> {
    if *pc + 2 > code.len() {
        return err("truncated u16 operand");
    }
    let v = u16::from_le_bytes([code[*pc], code[*pc + 1]]);
    *pc += 2;
    Ok(v)
}

fn read_i64(code: &[u8], pc: &mut usize) -> R<i64> {
    if *pc + 8 > code.len() {
        return err("truncated i64 operand");
    }
    let mut b = [0u8; 8];
    b.copy_from_slice(&code[*pc..*pc + 8]);
    *pc += 8;
    Ok(i64::from_le_bytes(b))
}

pub fn run<F: FnMut(i64)>(code: &[u8], entry: u32, mut out: F) -> R<i64> {
    if code.is_empty() {
        return err("empty code");
    }
    if entry as usize >= code.len() {
        return err("entry outside code");
    }

    let mut stack: Vec<i64> = Vec::with_capacity(256);
    let mut frames = vec![Frame {
        ret: usize::MAX,
        base: 0,
        locals: Vec::new(),
    }];
    let mut pc = entry as usize;

    loop {
        if pc >= code.len() {
            return err("pc left code");
        }
        let op = code[pc];
        pc += 1;

        match op {
            0x00 => {
                let frame = frames.last().unwrap();
                return Ok(if stack.len() > frame.base {
                    *stack.last().unwrap()
                } else {
                    0
                });
            }
            0x01 => stack.push(read_i64(code, &mut pc)?),
            0x02 => {
                let v = *stack.last().ok_or(VmError("dup on empty".into()))?;
                stack.push(v);
            }
            0x03 => {
                if stack.pop().is_none() {
                    return err("drop on empty");
                }
            }
            0x04 | 0x05 | 0x06 | 0x07 | 0x08 | 0x0a | 0x0b | 0x0c => {
                let b = stack.pop().ok_or(VmError("operand underflow".into()))?;
                let a = stack.pop().ok_or(VmError("operand underflow".into()))?;
                let v = match op {
                    0x04 => a.wrapping_add(b),
                    0x05 => a.wrapping_sub(b),
                    0x06 => a.wrapping_mul(b),
                    0x07 => {
                        if b == 0 {
                            return err("divide by zero");
                        }
                        a.wrapping_div(b)
                    }
                    0x08 => {
                        if b == 0 {
                            return err("modulo by zero");
                        }
                        a.wrapping_rem(b)
                    }
                    0x0a => (a == b) as i64,
                    0x0b => (a < b) as i64,
                    _ => (a <= b) as i64,
                };
                stack.push(v);
            }
            0x09 => {
                let a = stack.pop().ok_or(VmError("neg on empty".into()))?;
                stack.push(a.wrapping_neg());
            }
            0x10 => {
                let target = read_u32(code, &mut pc)? as usize;
                if target >= code.len() {
                    return err("jump outside code");
                }
                pc = target;
            }
            0x11 | 0x12 => {
                let target = read_u32(code, &mut pc)? as usize;
                let v = stack.pop().ok_or(VmError("branch on empty".into()))?;
                let take = if op == 0x11 { v == 0 } else { v != 0 };
                if take {
                    if target >= code.len() {
                        return err("jump outside code");
                    }
                    pc = target;
                }
            }
            0x13 => {
                let target = read_u32(code, &mut pc)? as usize;
                if pc >= code.len() {
                    return err("truncated argc");
                }
                let argc = code[pc] as usize;
                pc += 1;
                if target >= code.len() {
                    return err("call outside code");
                }
                if frames.len() >= MAX_FRAMES {
                    return err("call depth exceeded");
                }
                let frame = frames.last().unwrap();
                if stack.len() < frame.base + argc {
                    return err("not enough arguments on stack");
                }
                // 只吃掉实参，保留调用方已有的操作数（如上一次调用的返回值）
                let locals = stack[stack.len() - argc..].to_vec();
                stack.truncate(stack.len() - argc);
                let base = stack.len();
                frames.push(Frame {
                    ret: pc,
                    base,
                    locals,
                });
                pc = target;
            }
            0x14 => {
                let frame = frames.pop().unwrap();
                let v = if stack.len() > frame.base {
                    stack.pop().unwrap()
                } else {
                    0
                };
                stack.truncate(frame.base);
                match frames.last() {
                    None => return Ok(v),
                    Some(_) => {
                        pc = frame.ret;
                        stack.push(v);
                    }
                }
            }
            0x20 => {
                let idx = read_u16(code, &mut pc)? as usize;
                let frame = frames.last().unwrap();
                let v = *frame
                    .locals
                    .get(idx)
                    .ok_or(VmError(format!("local {idx} not set")))?;
                stack.push(v);
            }
            0x21 => {
                let idx = read_u16(code, &mut pc)? as usize;
                let v = stack.pop().ok_or(VmError("store on empty".into()))?;
                let frame = frames.last_mut().unwrap();
                if frame.locals.len() <= idx {
                    frame.locals.resize(idx + 1, 0);
                }
                frame.locals[idx] = v;
            }
            0x30 => {
                let v = stack.pop().ok_or(VmError("print on empty".into()))?;
                out(v);
            }
            other => return err(format!("unknown opcode 0x{other:02x}")),
        }

        if stack.len() > MAX_STACK {
            return err("stack overflow");
        }
    }
}
