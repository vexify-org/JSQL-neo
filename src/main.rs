use std::time::Instant;

use elfvm::{asm::Asm, build, elf, run, Mapped};

fn fib_program() -> Vec<u8> {
    let mut a = Asm::new();
    // 入口在最前面，先跳过函数体
    a.jmp("main");
    a.label("fib");
    a.load(0).push(2).op(0x0b); // n < 2
    a.jz("rec");
    a.load(0).ret();
    a.label("rec");
    a.load(0).push(1).op(0x05); // n - 1
    a.call("fib", 1);
    a.load(0).push(2).op(0x05); // n - 2
    a.call("fib", 1);
    a.op(0x04); // add
    a.ret();

    // 入口：fib(30) 并返回
    a.label("main");
    a.push(30);
    a.call("fib", 1);
    a.halt();
    a.finish().expect("assembly")
}

fn sum_loop(iters: i64) -> Vec<u8> {
    let mut a = Asm::new();
    a.push(0).store(0); // acc
    a.push(0).store(1); // i
    a.label("loop");
    a.load(1).push(iters).op(0x0b).jz("end");
    a.load(0).load(1).op(0x04).store(0);
    a.load(1).push(1).op(0x04).store(1);
    a.jmp("loop");
    a.label("end");
    a.load(0).halt();
    a.finish().expect("assembly")
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.first().map(String::as_str) {
        Some("gen") => {
            let out = args.get(1).cloned().unwrap_or_else(|| "fib.elf".into());
            let code = fib_program();
            std::fs::write(&out, build(&code, 0)).expect("write elf");
            println!("wrote {out} ({} bytes code)", code.len());
        }
        Some("run") => {
            let path = args.get(1).expect("usage: elfvm run <file.elf>");
            let mapped = Mapped::open(path).expect("mmap elf");
            let t0 = Instant::now();
            let v = run(mapped.code(), mapped.entry, |x| println!("{x}")).expect("vm");
            println!("= {v} in {:?}", t0.elapsed());
        }
        Some("bench") => {
            let iters: i64 = args.get(1).and_then(|s| s.parse().ok()).unwrap_or(10_000_000);
            let code = sum_loop(iters);
            let file = std::env::temp_dir().join("elfvm-bench.elf");
            std::fs::write(&file, build(&code, 0)).expect("write");

            let t0 = Instant::now();
            let mapped = Mapped::open(&file).expect("mmap");
            let load = t0.elapsed();
            let t1 = Instant::now();
            let v = run(mapped.code(), mapped.entry, |_| {}).expect("vm");
            let exec = t1.elapsed();
            let ops = iters as f64 / exec.as_secs_f64();
            println!("load (mmap+validate): {load:?}");
            println!("run  {iters} iters: {exec:?} → {ops:.1} Miters/s (sum={v})");
            let _ = std::fs::remove_file(&file);
        }
        Some("info") => {
            let path = args.get(1).expect("usage: elfvm info <file.elf>");
            let mapped = Mapped::open(path).expect("mmap elf");
            println!(
                "code {} bytes, entry {} (mmap, zero-copy)",
                mapped.code().len(),
                mapped.entry
            );
            println!("machine=0x{:04x} load_vaddr=0x{:x}", elf::MACHINE, elf::LOAD_VADDR);
        }
        _ => {
            eprintln!("usage: elfvm <gen [out.elf]|run <file.elf>|bench [iters]|info <file.elf>>");
            std::process::exit(2);
        }
    }
}
