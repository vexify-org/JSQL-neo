use std::process::Command;
use std::time::{SystemTime, UNIX_EPOCH};

use elfvm::{asm::Asm, build, elf, parse, run, JitProgram, Mapped};

fn tmp_file(tag: &str) -> std::path::PathBuf {
    let n = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    std::env::temp_dir().join(format!("elfvm-{tag}-{}-{n}.elf", std::process::id()))
}

fn fib_code(n: i64) -> Vec<u8> {
    let mut a = Asm::new();
    a.jmp("main");
    a.label("fib");
    a.load(0).push(2).op(0x0b).jz("rec");
    a.load(0).ret();
    a.label("rec");
    a.load(0).push(1).op(0x05).call("fib", 1);
    a.load(0).push(2).op(0x05).call("fib", 1);
    a.op(0x04).ret();
    a.label("main");
    a.push(n);
    a.call("fib", 1);
    a.halt();
    a.finish().unwrap()
}

#[test]
fn builds_a_real_elf64_executable() {
    let code = fib_code(10);
    let bytes = build(&code, 0);
    assert_eq!(&bytes[0..4], b"\x7fELF");
    assert_eq!(bytes[4], 2, "ELFCLASS64");
    assert_eq!(bytes[5], 1, "little endian");
    assert_eq!(u16::from_le_bytes([bytes[16], bytes[17]]), 2, "ET_EXEC");
    assert_eq!(
        u16::from_le_bytes([bytes[18], bytes[19]]),
        elf::MACHINE
    );
    let p = elf::EHDR_SIZE;
    assert_eq!(u32::from_le_bytes(bytes[p..p + 4].try_into().unwrap()), 1);
    let filesz = u64::from_le_bytes(bytes[p + 32..p + 40].try_into().unwrap());
    assert_eq!(filesz as usize, bytes.len(), "PT_LOAD covers the file");
    assert_eq!(parse(&bytes).unwrap().bytes, &code[..]);
}

#[test]
fn runs_arithmetic_in_a_registered_file() {
    let mut a = Asm::new();
    a.push(2).push(3).push(4).op(0x06).op(0x04).halt();
    let code = a.finish().unwrap();
    let path = tmp_file("arith");
    std::fs::write(&path, build(&code, 0)).unwrap();

    let mapped = Mapped::open(&path).unwrap();
    let v = run(mapped.code(), mapped.entry, |_| {}).unwrap();
    assert_eq!(v, 14);
    let _ = std::fs::remove_file(&path);
}

#[test]
fn recursive_fib_runs_from_mmap() {
    let code = fib_code(20);
    let path = tmp_file("fib");
    std::fs::write(&path, build(&code, 0)).unwrap();

    let mapped = Mapped::open(&path).unwrap();
    let v = run(mapped.code(), mapped.entry, |_| {}).unwrap();
    assert_eq!(v, 6765);
    let _ = std::fs::remove_file(&path);
}

#[test]
fn rejects_corrupted_files() {
    let code = fib_code(5);
    let mut bytes = build(&code, 0);
    bytes[0] = 0;
    assert!(parse(&bytes).is_err());

    let mut bytes = build(&code, 0);
    bytes.truncate(elf::CODE_OFFSET + code.len() - 1);
    assert!(parse(&bytes).is_err());

    let mut bytes = build(&code, 0);
    let h = elf::EHDR_SIZE + elf::PHDR_SIZE;
    bytes[h..h + 4].copy_from_slice(b"XXXX");
    assert!(parse(&bytes).is_err());

    assert!(parse(b"\x7fELF").is_err());
}

#[test]
fn rejects_bad_entry_and_bytecode() {
    let mut a = Asm::new();
    a.op(0xff).halt();
    let code = a.finish().unwrap();
    let err = run(&code, 0, |_| {}).unwrap_err();
    assert!(err.0.contains("unknown opcode"));

    let mut a = Asm::new();
    a.push(1).op(0x07).push(0).op(0x07).halt();
    let code = a.finish().unwrap();
    assert!(run(&code, 0, |_| {}).is_err(), "div by zero");

    let code = fib_code(5);
    assert!(run(&code, 9999, |_| {}).is_err(), "entry outside code");
}

fn sum_loop_code(iters: i64) -> Vec<u8> {
    let mut a = Asm::new();
    a.push(0).store(0);
    a.push(0).store(1);
    a.label("loop");
    a.load(1).push(iters).op(0x0b).jz("end");
    a.load(0).load(1).op(0x04).store(0);
    a.load(1).push(1).op(0x04).store(1);
    a.jmp("loop");
    a.label("end");
    a.load(0).halt();
    a.finish().unwrap()
}

#[test]
fn jit_runs_recursive_fib() {
    let code = fib_code(20);
    let prog = JitProgram::compile(&code, 0).unwrap();
    assert_eq!(prog.run0(), 6765);
}

#[test]
fn jit_matches_interpreter() {
    let code = sum_loop_code(10_000);
    let interp = run(&code, 0, |_| {}).unwrap();
    let prog = JitProgram::compile(&code, 0).unwrap();
    assert_eq!(prog.run0(), interp);
    assert_eq!(interp, 49_995_000);
}

#[test]
fn jit_matches_interpreter_from_mmap() {
    let code = fib_code(15);
    let path = tmp_file("jit");
    std::fs::write(&path, build(&code, 0)).unwrap();
    let mapped = Mapped::open(&path).unwrap();
    let interp = run(mapped.code(), mapped.entry, |_| {}).unwrap();
    let prog = JitProgram::compile(mapped.code(), mapped.entry).unwrap();
    let _ = std::fs::remove_file(&path);
    assert_eq!(prog.run0(), interp);
    assert_eq!(interp, 610);
}

#[test]
fn jit_rejects_bad_bytecode() {
    let mut a = Asm::new();
    a.op(0xff).halt();
    let code = a.finish().unwrap();
    assert!(JitProgram::compile(&code, 0).is_err(), "unknown opcode");

    let code = fib_code(5);
    assert!(JitProgram::compile(&code, 9999).is_err(), "entry outside code");
}

#[test]
fn readelf_recognises_the_container() {
    let code = fib_code(5);
    let path = tmp_file("readelf");
    std::fs::write(&path, build(&code, 0)).unwrap();

    let out = Command::new("readelf").arg("-h").arg(&path).output();
    let _ = std::fs::remove_file(&path);
    let out = match out {
        Ok(o) if o.status.success() => o,
        _ => return, // 环境没有 readelf 时跳过
    };
    let text = String::from_utf8_lossy(&out.stdout);
    assert!(text.contains("ELF64"), "{text}");
    assert!(text.contains("EXEC"), "{text}");
}
