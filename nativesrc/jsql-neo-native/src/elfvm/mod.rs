//! ELF 容器里的栈式字节码：解释器 + Cranelift JIT。
//!
//! 详见 `elf`（容器与校验）、`vm`（解释器）、`jit`（原生代码生成）。

pub mod elf;
pub mod jit;
pub mod vm;

pub use jit::{JitError, JitProgram};
pub use vm::{run as run_interp, VmError};
