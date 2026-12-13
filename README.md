# elfvm

Bytecode VM packed in a **real ELF64 container**, executed straight from `mmap` — no copy, no parse step at load time.

```
$ elfvm gen fib.elf && readelf -h fib.elf
Class:   ELF64        Type: EXEC        Machine: <unknown>: 0xe1f0
$ elfvm run fib.elf --jit
= 832040 in 24.76ms
```

## 为什么是 ELF

- ELF 已经是现成的、可 `mmap` 的容器：`PT_LOAD` 声明一段 R|X 映射，内核/加载器不需要理解字节码
- `readelf` / `file` / 各类构建工具原生认识，产物可被现有工具链检查
- 后续可平滑接入 `vmemex`：同一块共享内存里既放数据段也放代码段，跨进程零拷贝

## 文件布局（全部小端）

```
0x00  Elf64_Ehdr     64B   e_type = ET_EXEC, e_machine = 0xE1F0
0x40  Elf64_Phdr     56B   PT_LOAD, p_offset = 0, p_flags = R|X, p_vaddr = 0x400000
0x78  payload hdr    16B   "ELFV" | ver u16 | flags u16 | code_len u32 | entry u32
0x88  code           ..    字节码
```

加载器只校验：magic、ELF64/LE、ET_EXEC、仅一个 `PT_LOAD` 且从偏移 0 开始、载荷 magic/version、`code_len` 与 `entry` 边界。校验通过后直接把 `&mmap[0x88..]` 交给解释器——零拷贝。

## ISA（v1，栈式，i64）

| 字节 | 指令 | 说明 |
|---|---|---|
| `00` | HALT | 返回栈顶 |
| `01 i64` | PUSH | 立即数 |
| `02/03` | DUP / DROP | |
| `04..08` | ADD SUB MUL DIV MOD | wrapping，除零报错 |
| `09` | NEG | |
| `0a/0b/0c` | EQ LT LE | 压 0/1 |
| `10 u32` | JMP | 绝对偏移 |
| `11 u32` / `12 u32` | JZ / JNZ | 弹栈判断 |
| `13 u32 u8` | CALL | 目标偏移 + 实参个数 |
| `14` | RET | 弹返回值 |
| `20 u16` / `21 u16` | LOAD / STORE | 当前帧局部槽 |
| `30` | PRINT | 宿主回调输出 |

调用约定：实参从调用方栈顶取，进入新帧后落在局部槽 `0..argc`。递归 fib(30) 已验证。

## 执行路径

两条路径共享同一份字节码与调用约定：

- **解释器**（`run`）：逐条分发，所有 pc/栈/槽访问带边界检查。用于不可信输入。
- **Cranelift JIT**（`run --jit` / `bench`）：按入口与 `CALL` 目标切分函数区域，编译成 Linux 原生机器码。操作数栈落在栈槽里、`sp` 作为 SSA 变量在循环中提升为寄存器，局部槽静态寻址，`CALL` 变成真实 `call` 指令，跨区域 `JMP` 变成尾调用。编译假设字节码已通过 `elf::parse` 校验且由可信汇编器生成；`PRINT` 在 JIT 路径被丢弃。

## 构建 / 测试 / 基准

```
cargo build --release
cargo test --release
./target/release/elfvm gen fib.elf
./target/release/elfvm run fib.elf          # 解释器
./target/release/elfvm run fib.elf --jit    # JIT
./target/release/elfvm bench 2000000        # 同一条字节码跑两条路径
```

实测（本机，release，2,000,000 次循环）：

| 项 | 数字 |
|---|---:|
| mmap + 校验加载 | ~8 µs |
| 解释器 | 1.04 s → 1.93 Miters/s |
| Cranelift JIT | 17.0 ms → 117.6 Miters/s（编译约 1.0 ms） |
| 加速比 | **61×**，两条路径结果一致（1999999000000/1999999000000） |
| 递归 fib(30) JIT | 24.8 ms → 832040 |

对比：同一循环 Node 里约 2 ms。JIT 后已进入同一量级（差距约 8×，主要来自栈式 ISA 每次 push/pop 的访存）。

## 安全边界

- 只接受无重定位、无符号表的最小 ELF；不执行宿主 ISA，不碰系统调用
- 所有 pc / 栈 / 局部槽访问都做边界检查；栈上限 2^20，调用深度上限 10,000
- 字节码只能通过 `PRINT` 与宿主交互，宿主决定暴露什么

## Roadmap

1. `napi` 绑定：Node 里 `open(file)` 返回句柄，`call(args)` 走 mmap 零拷贝
2. 更多类型：f64、字符串（偏移+长度指向同一映射）、结构化列
3. 与 `vmemex` 合并：共享内存里的代码段 + 数据段，跨进程调用
4. JIT 深化：把栈式操作数消费成 SSA、寄存器内联，去掉每指令的栈槽访存
