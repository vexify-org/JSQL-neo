//! Cranelift JIT：把字节码按函数区域编译成宿主机器码。
//!
//! 与解释器共享同一份 ISA，但：
//! - 操作数栈放在 JIT 函数的栈槽里，sp 作为 SSA 变量，循环里会变成寄存器
//! - 局部变量槽静态寻址，LOAD/STORE 直接变成 `[rbp-…]` 访存
//! - CALL 变成真实函数调用，目标地址在 finalize 后直接跳转
//!
//! 安全性：编译前做静态深度分析（操作数栈上下界、局部槽索引、调用元数），
//! 任何越界字节码直接拒绝；DIV/MOD 除零走宿主辅助函数置 trap 标记，不会
//! 触发 SIGFPE。递归深度仍由宿主线程栈决定，不可信输入请走解释器。

use std::cell::Cell;
use std::collections::{BTreeMap, BTreeSet};

use cranelift_codegen::ir::condcodes::IntCC;
use cranelift_codegen::ir::types::I64;
use cranelift_codegen::ir::{AbiParam, InstBuilder, MemFlags, StackSlotData, StackSlotKind};
use cranelift_codegen::settings::{self, Configurable};
use cranelift_frontend::{FunctionBuilder, FunctionBuilderContext, Variable};
use cranelift_jit::{JITBuilder, JITModule};
use cranelift_module::{default_libcall_names, FuncId, Linkage, Module};

pub const OP_STACK_SLOTS: usize = 4096;
pub const LOCAL_SLOTS: usize = 256;

#[derive(Debug)]
pub struct JitError(pub String);

impl std::fmt::Display for JitError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "jit error: {}", self.0)
    }
}

impl std::error::Error for JitError {}

type R<T> = Result<T, JitError>;

fn err<T>(msg: impl Into<String>) -> R<T> {
    Err(JitError(msg.into()))
}

thread_local! {
    /// 0 = 正常，1 = 除零，2 = 取模零。
    static TRAP: Cell<u32> = const { Cell::new(0) };
}

extern "C" fn jit_sdiv(a: i64, b: i64) -> i64 {
    if b == 0 {
        TRAP.with(|t| t.set(1));
        0
    } else {
        a.wrapping_div(b)
    }
}

extern "C" fn jit_srem(a: i64, b: i64) -> i64 {
    if b == 0 {
        TRAP.with(|t| t.set(2));
        0
    } else {
        a.wrapping_rem(b)
    }
}

/// 取走并清空 trap 标记（宿主在每次执行后调用）。
pub fn take_trap() -> u32 {
    TRAP.with(|t| t.replace(0))
}

/// 指令长度（用于静态切分基本块）。
fn inst_len(code: &[u8], at: usize) -> R<usize> {
    let op = *code.get(at).ok_or(JitError("pc out of code".into()))?;
    Ok(match op {
        0x01 => 9,
        0x10 | 0x11 | 0x12 => 5,
        0x13 => 6,
        0x20 | 0x21 => 3,
        0x00 | 0x02 | 0x03 | 0x04..=0x09 | 0x0a..=0x0c | 0x14 | 0x30 => 1,
        other => return err(format!("unknown opcode 0x{other:02x}")),
    })
}

fn read_u32(code: &[u8], at: usize) -> u32 {
    u32::from_le_bytes([code[at], code[at + 1], code[at + 2], code[at + 3]])
}

fn is_terminator(op: u8) -> bool {
    matches!(op, 0x00 | 0x10 | 0x14)
}

fn is_cond(op: u8) -> bool {
    matches!(op, 0x11 | 0x12)
}

struct FuncPlan {
    start: usize,
    end: usize,
    argc: usize,
}

pub struct JitProgram {
    module: JITModule,
    entry_id: FuncId,
    entry_argc: usize,
}

fn build_module() -> R<JITModule> {
    let mut flags = settings::builder();
    flags
        .set("opt_level", "speed")
        .map_err(|e| JitError(e.to_string()))?;
    flags
        .set("is_pic", "false")
        .map_err(|e| JitError(e.to_string()))?;
    let isa = cranelift_native::builder()
        .map_err(|e| JitError(e.to_string()))?
        .finish(settings::Flags::new(flags))
        .map_err(|e| JitError(e.to_string()))?;
    let mut builder = JITBuilder::with_isa(isa, default_libcall_names());
    builder.symbol("elfvm_sdiv", jit_sdiv as *const u8);
    builder.symbol("elfvm_srem", jit_srem as *const u8);
    Ok(JITModule::new(builder))
}

impl JitProgram {
    pub fn compile(code: &[u8], entry: u32) -> R<JitProgram> {
        if code.is_empty() {
            return err("empty code");
        }
        let entry = entry as usize;
        if entry >= code.len() {
            return err("entry outside code");
        }

        // 第一遍：扫描所有 CALL，函数边界 = 入口 ∪ 调用目标；同时确定 argc。
        let mut starts: BTreeSet<usize> = BTreeSet::new();
        let mut argc_of: BTreeMap<usize, usize> = BTreeMap::new();
        starts.insert(entry);
        argc_of.insert(entry, 0);
        let mut at = 0usize;
        while at < code.len() {
            let op = code[at];
            let len = inst_len(code, at)?;
            if at + len > code.len() {
                return err("truncated instruction");
            }
            if op == 0x13 {
                let target = read_u32(code, at + 1) as usize;
                let argc = code[at + 5] as usize;
                if target >= code.len() {
                    return err("call target outside code");
                }
                if argc > LOCAL_SLOTS {
                    return err("call arity exceeds local slots");
                }
                starts.insert(target);
                match argc_of.get(&target) {
                    Some(prev) if *prev != argc => return err("inconsistent call arity"),
                    _ => {
                        argc_of.insert(target, argc);
                    }
                }
            }
            at += len;
        }

        // JMP 跨出当前区域时，把目标提升为独立函数（入口跳板 / 尾调用）。
        loop {
            let sv: Vec<usize> = starts.iter().copied().collect();
            let mut changed = false;
            for (i, &s) in sv.iter().enumerate() {
                let end = sv.get(i + 1).copied().unwrap_or(code.len());
                let mut at = s;
                while at < end {
                    let op = code[at];
                    let len = inst_len(code, at)?;
                    if op == 0x10 {
                        let t = read_u32(code, at + 1) as usize;
                        if t < code.len() && (t < s || t >= end) && starts.insert(t) {
                            changed = true;
                        }
                        argc_of.entry(t).or_insert(0);
                    }
                    at += len;
                }
            }
            if !changed {
                break;
            }
        }

        let mut plans: Vec<FuncPlan> = Vec::new();
        let starts_vec: Vec<usize> = starts.iter().copied().collect();
        for (i, &s) in starts_vec.iter().enumerate() {
            let end = starts_vec.get(i + 1).copied().unwrap_or(code.len());
            plans.push(FuncPlan {
                start: s,
                end,
                argc: *argc_of.get(&s).unwrap_or(&0),
            });
        }

        // 第二遍：声明所有函数（先声明再定义，允许前向调用）。
        let mut module = build_module()?;
        let mut ids: BTreeMap<usize, FuncId> = BTreeMap::new();
        for p in &plans {
            let mut sig = module.make_signature();
            for _ in 0..p.argc {
                sig.params.push(AbiParam::new(I64));
            }
            sig.returns.push(AbiParam::new(I64));
            let id = module
                .declare_function(&format!("f_{}", p.start), Linkage::Export, &sig)
                .map_err(|e| JitError(e.to_string()))?;
            ids.insert(p.start, id);
        }

        // 除零辅助函数：DIV/MOD 通过宿主函数执行，避免生成触发 SIGFPE 的指令。
        let mut helper_sig = module.make_signature();
        helper_sig.params.push(AbiParam::new(I64));
        helper_sig.params.push(AbiParam::new(I64));
        helper_sig.returns.push(AbiParam::new(I64));
        let sdiv_id = module
            .declare_function("elfvm_sdiv", Linkage::Import, &helper_sig)
            .map_err(|e| JitError(e.to_string()))?;
        let srem_id = module
            .declare_function("elfvm_srem", Linkage::Import, &helper_sig)
            .map_err(|e| JitError(e.to_string()))?;
        let helpers = Helpers {
            sdiv: sdiv_id,
            srem: srem_id,
        };

        // 第三遍：静态校验 + 逐个编译函数体。
        for p in &plans {
            validate_depths(code, p)?;
            compile_func(&mut module, code, p, &ids, &argc_of, &helpers)?;
        }

        module
            .finalize_definitions()
            .map_err(|e| JitError(e.to_string()))?;

        Ok(JitProgram {
            module,
            entry_id: *ids.get(&entry).unwrap(),
            entry_argc: *argc_of.get(&entry).unwrap_or(&0),
        })
    }

    pub fn entry_argc(&self) -> usize {
        self.entry_argc
    }

    /// 执行入口函数；参数个数必须与字节码里的调用约定一致。
    pub fn run(&self, args: &[i64]) -> R<i64> {
        if args.len() != self.entry_argc {
            return err(format!(
                "entry expects {} argument(s), got {}",
                self.entry_argc,
                args.len()
            ));
        }
        TRAP.with(|t| t.set(0));
        let ptr = self.module.get_finalized_function(self.entry_id);
        let v = unsafe {
            match args.len() {
                0 => {
                    let f: extern "C" fn() -> i64 = std::mem::transmute(ptr);
                    f()
                }
                1 => {
                    let f: extern "C" fn(i64) -> i64 = std::mem::transmute(ptr);
                    f(args[0])
                }
                2 => {
                    let f: extern "C" fn(i64, i64) -> i64 = std::mem::transmute(ptr);
                    f(args[0], args[1])
                }
                _ => return err("entry supports at most 2 arguments"),
            }
        };
        Ok(v)
    }
}

struct Helpers {
    sdiv: FuncId,
    srem: FuncId,
}

/// 静态校验：操作数栈的上下界、局部槽索引、跳转目标。
///
/// 每条指令对深度的作用是确定的，因此可以对每个基本块求出进入深度的
/// `[min, max]` 区间；沿控制流做不动点迭代。只要全路径 `min >= 0` 且
/// `max <= OP_STACK_SLOTS`，运行时的 sp 就必然落在栈槽内。
fn validate_depths(code: &[u8], plan: &FuncPlan) -> R<()> {
    let mut entry: BTreeMap<usize, (i64, i64)> = BTreeMap::new();
    entry.insert(plan.start, (0, 0));
    let mut work: Vec<usize> = vec![plan.start];
    let limit = OP_STACK_SLOTS as i64;
    let mut steps = 0usize;

    while let Some(start) = work.pop() {
        steps += 1;
        if steps > 200_000 {
            return err("control flow too complex to validate");
        }
        let (mut dmin, mut dmax) = entry[&start];
        let mut at = start;
        loop {
            if at >= plan.end {
                break;
            }
            let op = code[at];
            let len = inst_len(code, at)?;
            if at + len > plan.end {
                return err("instruction crosses function boundary");
            }
            let delta = match op {
                0x01 | 0x02 | 0x20 => 1,
                0x03 | 0x04..=0x08 | 0x0a..=0x0c | 0x11 | 0x12 | 0x21 | 0x30 => -1,
                0x09 => 0,
                0x13 => 1 - code[at + 5] as i64,
                0x00 | 0x10 | 0x14 => 0,
                other => return err(format!("unknown opcode 0x{other:02x}")),
            };
            if op == 0x20 || op == 0x21 {
                let idx = u16::from_le_bytes([code[at + 1], code[at + 2]]) as usize;
                if idx >= LOCAL_SLOTS {
                    return err(format!("local slot {idx} out of range"));
                }
            }
            dmin += delta;
            dmax += delta;
            if dmin < 0 {
                return err("operand stack underflow");
            }
            if dmax > limit {
                return err("operand stack overflow");
            }

            let next = at + len;
            match op {
                0x00 | 0x14 => break,
                0x10 => {
                    let t = read_u32(code, at + 1) as usize;
                    if t >= plan.start && t < plan.end {
                        merge(&mut entry, &mut work, t, dmin, dmax);
                    }
                    break;
                }
                0x11 | 0x12 => {
                    let t = read_u32(code, at + 1) as usize;
                    if t >= plan.start && t < plan.end {
                        merge(&mut entry, &mut work, t, dmin, dmax);
                    } else {
                        return err("conditional branch outside function");
                    }
                    at = next;
                }
                _ => at = next,
            }
        }
    }
    Ok(())
}

fn merge(
    entry: &mut BTreeMap<usize, (i64, i64)>,
    work: &mut Vec<usize>,
    at: usize,
    mn: i64,
    mx: i64,
) {
    match entry.get_mut(&at) {
        Some((emn, emx)) => {
            let next = (*emn).min(mn);
            let next_max = (*emx).max(mx);
            if (next, next_max) != (*emn, *emx) {
                *emn = next;
                *emx = next_max;
                work.push(at);
            }
        }
        None => {
            entry.insert(at, (mn, mx));
            work.push(at);
        }
    }
}

fn compile_func(
    module: &mut JITModule,
    code: &[u8],
    plan: &FuncPlan,
    ids: &BTreeMap<usize, FuncId>,
    argc_of: &BTreeMap<usize, usize>,
    helpers: &Helpers,
) -> R<()> {
    let mut ctx = module.make_context();
    let mut sig = module.make_signature();
    for _ in 0..plan.argc {
        sig.params.push(AbiParam::new(I64));
    }
    sig.returns.push(AbiParam::new(I64));
    ctx.func.signature = sig;

    let mut fb_ctx = FunctionBuilderContext::new();
    let mut builder = FunctionBuilder::new(&mut ctx.func, &mut fb_ctx);

    // 扫描本区域，收集基本块边界。
    let mut blocks: BTreeSet<usize> = BTreeSet::new();
    blocks.insert(plan.start);
    let mut offs: Vec<usize> = Vec::new();
    let mut at = plan.start;
    while at < plan.end {
        offs.push(at);
        let op = code[at];
        let len = inst_len(code, at)?;
        if at + len > plan.end {
            return err("instruction crosses function boundary");
        }
        match op {
            0x10..=0x12 => {
                let t = read_u32(code, at + 1) as usize;
                let outside = t < plan.start || t >= plan.end;
                if outside {
                    // 只允许 JMP 出区域做尾调用
                    if op == 0x10 && argc_of.contains_key(&t) {
                        // ok
                    } else {
                        return err("branch outside function");
                    }
                } else {
                    blocks.insert(t);
                }
                let next = at + len;
                if next < plan.end {
                    blocks.insert(next);
                } else if op == 0x11 || op == 0x12 {
                    return err("function ends with conditional branch");
                }
            }
            0x00 | 0x14 => {
                let next = at + len;
                if next < plan.end {
                    blocks.insert(next);
                }
            }
            _ => {}
        }
        at += len;
    }

    let mut block_map: BTreeMap<usize, cranelift_codegen::ir::Block> = BTreeMap::new();
    for &b in &blocks {
        block_map.insert(b, builder.create_block());
    }
    // 入口块参数必须与函数签名一致
    let entry_blk = block_map[&plan.start];
    for _ in 0..plan.argc {
        builder.append_block_param(entry_blk, I64);
    }

    let sp = Variable::from_u32(0);
    builder.declare_var(sp, I64);
    let op_slot = builder.create_sized_stack_slot(StackSlotData::new(
        StackSlotKind::ExplicitSlot,
        (OP_STACK_SLOTS * 8) as u32,
        3,
    ));
    let local_slot = builder.create_sized_stack_slot(StackSlotData::new(
        StackSlotKind::ExplicitSlot,
        (LOCAL_SLOTS * 8) as u32,
        3,
    ));

    let mut current: Option<usize> = None;
    let mut terminated = false;

    for (idx, &off) in offs.iter().enumerate() {
        if let Some(&blk) = block_map.get(&off) {
            if current != Some(off) {
                // 直线代码中间出现跳转目标：先给上一个块补 fallthrough
                if current.is_some() && !terminated {
                    builder.ins().jump(blk, &[]);
                }
                builder.switch_to_block(blk);
                current = Some(off);
            }
        }
        let next_off = offs.get(idx + 1).copied().unwrap_or(plan.end);

        if off == plan.start {
            // 入口初始化：sp=0，slot0=0（空的 HALT/RET 返回 0）
            let zero = builder.ins().iconst(I64, 0);
            builder.def_var(sp, zero);
            builder.ins().stack_store(zero, op_slot, 0);
            // 形参落到局部槽 0..argc
            let params: Vec<_> = builder.block_params(block_map[&plan.start]).to_vec();
            for (i, v) in params.into_iter().enumerate().take(plan.argc) {
                builder.ins().stack_store(v, local_slot, (i * 8) as i32);
            }
        }

        let op = code[off];
        match op {
            0x00 => {
                let v = ret_value(&mut builder, sp, op_slot);
                builder.ins().return_(&[v]);
            }
            0x01 => {
                let imm = i64::from_le_bytes(code[off + 1..off + 9].try_into().unwrap());
                let v = builder.ins().iconst(I64, imm);
                push_val(&mut builder, sp, op_slot, v);
            }
            0x02 => {
                let v = peek_top(&mut builder, sp, op_slot);
                push_val(&mut builder, sp, op_slot, v);
            }
            0x03 => {
                let spv = builder.use_var(sp);
                let one = builder.ins().iconst(I64, 1);
                let nsp = builder.ins().isub(spv, one);
                builder.def_var(sp, nsp);
            }
            0x04..=0x06 | 0x0a..=0x0c => {
                let b = pop_val(&mut builder, sp, op_slot);
                let a = pop_val(&mut builder, sp, op_slot);
                let v = match op {
                    0x04 => builder.ins().iadd(a, b),
                    0x05 => builder.ins().isub(a, b),
                    0x06 => builder.ins().imul(a, b),
                    0x0a => {
                        let c = builder.ins().icmp(IntCC::Equal, a, b);
                        builder.ins().uextend(I64, c)
                    }
                    0x0b => {
                        let c = builder.ins().icmp(IntCC::SignedLessThan, a, b);
                        builder.ins().uextend(I64, c)
                    }
                    _ => {
                        let c = builder.ins().icmp(IntCC::SignedLessThanOrEqual, a, b);
                        builder.ins().uextend(I64, c)
                    }
                };
                push_val(&mut builder, sp, op_slot, v);
            }
            0x07 | 0x08 => {
                let b = pop_val(&mut builder, sp, op_slot);
                let a = pop_val(&mut builder, sp, op_slot);
                // 除零不能在机器指令层直接触发（SIGFPE 会带走整个进程），
                // 交给宿主辅助函数判断并置 trap。
                let fid = if op == 0x07 {
                    helpers.sdiv
                } else {
                    helpers.srem
                };
                let callee = module.declare_func_in_func(fid, builder.func);
                let call = builder.ins().call(callee, &[a, b]);
                let v = builder.inst_results(call)[0];
                push_val(&mut builder, sp, op_slot, v);
            }
            0x09 => {
                let a = pop_val(&mut builder, sp, op_slot);
                let v = builder.ins().ineg(a);
                push_val(&mut builder, sp, op_slot, v);
            }
            0x10 => {
                let t = read_u32(code, off + 1) as usize;
                if t >= plan.start && t < plan.end {
                    builder.ins().jump(block_map[&t], &[]);
                } else if let Some(&fid) = ids.get(&t) {
                    // 跳转到另一个函数区域 = 尾调用
                    if *argc_of.get(&t).unwrap_or(&0) != 0 {
                        return err("tail jump to function with arguments");
                    }
                    let callee = module.declare_func_in_func(fid, builder.func);
                    let call = builder.ins().call(callee, &[]);
                    let res = builder.inst_results(call)[0];
                    builder.ins().return_(&[res]);
                } else {
                    return err("jump outside function");
                }
            }
            0x11 | 0x12 => {
                let t = read_u32(code, off + 1) as usize;
                let v = pop_val(&mut builder, sp, op_slot);
                let zero = builder.ins().iconst(I64, 0);
                let is_zero = builder.ins().icmp(IntCC::Equal, v, zero);
                let (then_b, else_b) = if op == 0x11 {
                    (block_map[&t], block_map[&next_off])
                } else {
                    (block_map[&next_off], block_map[&t])
                };
                builder.ins().brif(is_zero, then_b, &[], else_b, &[]);
            }
            0x13 => {
                let t = read_u32(code, off + 1) as usize;
                let argc = code[off + 5] as usize;
                let fid = *ids.get(&t).ok_or(JitError("unknown call target".into()))?;
                let mut args: Vec<_> = (0..argc)
                    .map(|_| pop_val(&mut builder, sp, op_slot))
                    .collect();
                args.reverse();
                let callee = module.declare_func_in_func(fid, builder.func);
                let call = builder.ins().call(callee, &args);
                let res = builder.inst_results(call)[0];
                push_val(&mut builder, sp, op_slot, res);
            }
            0x14 => {
                let v = ret_value(&mut builder, sp, op_slot);
                builder.ins().return_(&[v]);
            }
            0x20 => {
                let idx = u16::from_le_bytes([code[off + 1], code[off + 2]]) as i32;
                let v = builder.ins().stack_load(I64, local_slot, idx * 8);
                push_val(&mut builder, sp, op_slot, v);
            }
            0x21 => {
                let idx = u16::from_le_bytes([code[off + 1], code[off + 2]]) as i32;
                let v = pop_val(&mut builder, sp, op_slot);
                builder.ins().stack_store(v, local_slot, idx * 8);
            }
            0x30 => {
                // PRINT：JIT 路径不接宿主回调，直接丢弃（纯计算场景）
                let _ = pop_val(&mut builder, sp, op_slot);
            }
            other => return err(format!("unknown opcode 0x{other:02x}")),
        }

        terminated = is_terminator(op) || is_cond(op);
    }

    // 函数末尾自然落下：返回栈顶
    if let Some(last) = offs.last() {
        if !is_terminator(code[*last]) && !is_cond(code[*last]) {
            let v = ret_value(&mut builder, sp, op_slot);
            builder.ins().return_(&[v]);
        }
    }

    builder.seal_all_blocks();
    builder.finalize();

    let id = ids[&plan.start];
    module
        .define_function(id, &mut ctx)
        .map_err(|e| JitError(format!("{e:?}")))?;
    module.clear_context(&mut ctx);
    Ok(())
}

fn push_val(
    b: &mut FunctionBuilder,
    sp: Variable,
    slot: cranelift_codegen::ir::StackSlot,
    v: cranelift_codegen::ir::Value,
) {
    let spv = b.use_var(sp);
    let base = b.ins().stack_addr(I64, slot, 0);
    let off = b.ins().imul_imm(spv, 8);
    let addr = b.ins().iadd(base, off);
    b.ins().store(MemFlags::new(), v, addr, 0);
    let one = b.ins().iconst(I64, 1);
    let nsp = b.ins().iadd(spv, one);
    b.def_var(sp, nsp);
}

fn pop_val(
    b: &mut FunctionBuilder,
    sp: Variable,
    slot: cranelift_codegen::ir::StackSlot,
) -> cranelift_codegen::ir::Value {
    let spv = b.use_var(sp);
    let one = b.ins().iconst(I64, 1);
    let nsp = b.ins().isub(spv, one);
    b.def_var(sp, nsp);
    let base = b.ins().stack_addr(I64, slot, 0);
    let off = b.ins().imul_imm(nsp, 8);
    let addr = b.ins().iadd(base, off);
    b.ins().load(I64, MemFlags::new(), addr, 0)
}

fn peek_top(
    b: &mut FunctionBuilder,
    sp: Variable,
    slot: cranelift_codegen::ir::StackSlot,
) -> cranelift_codegen::ir::Value {
    let spv = b.use_var(sp);
    let one = b.ins().iconst(I64, 1);
    let idx = b.ins().isub(spv, one);
    let base = b.ins().stack_addr(I64, slot, 0);
    let off = b.ins().imul_imm(idx, 8);
    let addr = b.ins().iadd(base, off);
    b.ins().load(I64, MemFlags::new(), addr, 0)
}

/// 返回栈顶；栈空返回 slot0（入口已置 0）。
fn ret_value(
    b: &mut FunctionBuilder,
    sp: Variable,
    slot: cranelift_codegen::ir::StackSlot,
) -> cranelift_codegen::ir::Value {
    let spv = b.use_var(sp);
    let zero = b.ins().iconst(I64, 0);
    let one = b.ins().iconst(I64, 1);
    let idx0 = b.ins().isub(spv, one);
    let is_zero = b.ins().icmp(IntCC::Equal, spv, zero);
    let idx = b.ins().select(is_zero, zero, idx0);
    let base = b.ins().stack_addr(I64, slot, 0);
    let off = b.ins().imul_imm(idx, 8);
    let addr = b.ins().iadd(base, off);
    b.ins().load(I64, MemFlags::new(), addr, 0)
}
