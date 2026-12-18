# 对照：JSQL-NEO vs 李语言（li）

> 校正于 **2026-12-18**，双方均按当日 `main` 实测。
>
> **校正说明**：本文旧版把 li 写成「Rust 实现的编译器（Rust ~26.9k 行）」，并在后续修订中据此推断「li 体量更大」——两条都错。li 是 **C++20 实现的脚本语言**，**Rust 0 行**，版本 **v0.1.1**，实测源码体量远小于 JSQL-NEO。下表全部按仓库实测重写。
>
> - JSQL-NEO：本仓库 `main`（504 个跟踪文件）
> - li：[LiStudioorg/li](https://github.com/LiStudioorg/li) `7803e2f`（88 个跟踪文件）

两者定位不同：JSQL-NEO 是**嵌入式数据库 + 多协议服务 + 全栈交付**，li 是**中文优先、纯 JIT 的脚本语言**（`li 源文件.li` 直接编译到内存执行，不产二进制，不自举）。下面的对比只看工程指标，不代表功能可替代关系。

| 维度 | JSQL-NEO | li | 结论 |
| --- | --- | --- | --- |
| 实现语言 | JS ~49.5k + Rust ~4.9k + TS ~0.7k 行 | C++20；Rust **0** 行 | 不能按「Rust 行数」比较 |
| 源码体量（不含测试） | ~55.1k 行 | ~7.8k 行（`src/`；含 tests 共 ~9.7k） | JSQL-NEO |
| 测试 | ~39.8k 行 | ~1.8k 行 | JSQL-NEO |
| 文档 | ~3.2k 行 | ~1.6k 行，语法 / 构建 / 包管理 / 发布 | JSQL-NEO（旧版称 li 文档领先，结论反转） |
| CI | 4 个 workflow，三平台 × Node 18/20/22/24 | 1 个 workflow（`release.yml`） | JSQL-NEO |
| 仓库规模 | 504 个跟踪文件 | 88 个跟踪文件 | JSQL-NEO |
| 交付形态 | npm 包、CLI、TUI、Web UI、WASM、浏览器示例、原生模块、ORM 示例 | 语言实现、官方库（`libs/`）、示例、安装脚本 | JSQL-NEO（产品化） |
| 代码分层 | Rust core + JS 兼容层 + 多协议服务；`lib/sql.js` 单文件偏重 | `lexer` / `parser` / `sema` / `hir` / `jit` / `gc` 分层清楚，单 C++ 实现 | li 略优 |
| 已覆盖场景 | Node、浏览器 WASM、CLI、TUI、Web UI、四种数据库协议、原生模块 | 中文脚本语言的 JIT 编译执行与官方库 | JSQL-NEO（场景宽度） |

## 怎么读这张表

**领先项来自交付形态与回归密度。** 同一份引擎做成了 npm 包、CLI、TUI、Web UI、WASM 和四种 Wire Protocol，每个修复都沉淀成 `test/issue-*.test.js`，所以源码量、测试量、场景覆盖自然更大。这衡量的是「工程面宽度」，不是单点性能。

**li 的优势在分层，不在体量。** 它把 lexer / parser / sema / hir / jit / gc 拆成独立模块，32 个源文件、约 7.8k 行就把一门语言的 JIT 跑通；我们的 Rust core 只有 `engine/` 与 `storage/` 两组，更多逻辑堆在 JS 层，`lib/sql.js` 一个文件承担词法、语法、计划与执行。这是真实的架构差距，与行数多少无关。

**两者不可直接比较的部分。** li 不做自举、没有 Wire Protocol、也不是数据库；我们不做语言前端。任何「谁更强」的结论都要先限定维度。

## 数据口径

- 行数取 `git ls-files` + `wc -l`，不含 `node_modules/`、`target/`、`dist/` 与二进制。
- 源码体量不含 `test/`；测试行数单独统计。
- 语言判定看构建文件：JSQL-NEO 的 `Cargo.toml` / `package.json`，li 的 `Makefile` 为 `-std=c++20` 且全仓库 0 个 `.rs` 文件。
- 引用任何一行数字前先重新核对 commit 与日期——本文已经因为沿用旧快照把 C++ 项目写成 Rust 编译器，并因此把体量关系判反了一次。

## 已采取的行动

- 新增 [架构总览](architecture.md)：分层图、目录地图、写路径 / 读路径、引擎选择、构建与测试分层，补上「代码怎么组织」这一块的缺口。
- 新增 [XQL 语言参考](xql-language.md)：把 vendored 的 `lib/xql` 从源码整理成正式语言文档。
- 分层问题不在短期内重写 `lib/sql.js`，而是先在架构文档里明确 parser / executor 的边界与测试锚点，后续迭代按边界拆分。

## 维护方式

这张表只在**双方仓库都有显著变化**时更新。任何数字都必须注明 commit、统计日期、统计口径与实现语言；跨语言对比先核对语言构成，再谈行数。
