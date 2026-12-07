# 对照：JSQL-NEO vs li

> 适用于 **v6.10.4**。数据统计于 2026-12-03，双方均为当前 `main`。

两者定位不同：JSQL-NEO 是**嵌入式数据库 + 多协议服务 + 全栈交付**，li 是**Rust 实现的编译器项目**。下面的对比只看工程指标，不代表功能可替代关系。

| 维度 | JSQL-NEO | li | 结论 |
| --- | --- | --- | --- |
| 仓库规模 | 400 个跟踪文件 | 152 个跟踪文件 | JSQL-NEO |
| 源码体量 | JS ~67.7k + Rust ~3.4k + TS ~638 行 | Rust ~26.9k + C ~1.2k 行 | JSQL-NEO（覆盖面） |
| 测试 | ~25.7k 行 / 237 个文件 | ~6.3k 行 | JSQL-NEO |
| CI | 4 个 workflow，Ubuntu / macOS / Windows × Node 18/20/22/24 | 3 个 workflow，含测试、Clippy、fmt、自举验证 | JSQL-NEO（矩阵广度） |
| 交付形态 | npm 包、CLI、TUI、Web UI、WASM、浏览器示例、原生模块、ORM 示例 | 编译器、示例、文档、网站、安装脚本 | JSQL-NEO（产品化） |
| 文档 | ~6.9k 行，API / CLI / 四种协议 / SQL 参考 | ~9.3k 行，语言规范、架构、运行时较完整 | li 略优 |
| 代码分层 | Rust core + JS 兼容层 + 多协议服务；模块多，但 `lib/sql.js` 单文件偏重 | lexer / parser / sema / IR / codegen / VM 分层清楚 | li 略优 |
| 已覆盖场景 | Node、浏览器 WASM、CLI、TUI、Web UI、四种数据库协议、原生模块 | 本地编译器、VM、LLVM 文本后端、示例程序 | JSQL-NEO |
| Issue 修复痕迹 | 大量回归测试与 issue 修复记录 | 少量引用 | JSQL-NEO |

## 怎么读这张表

**领先项来自交付形态与回归密度。** 我们把同一份引擎做成了 npm 包、CLI、TUI、Web UI、WASM 和四种 Wire Protocol，每个修复都沉淀为 `test/issue-*.test.js`，所以文件数、测试量、场景覆盖自然更大。这衡量的是"工程面宽度"，不是单点性能。

**落后项集中在文档深度与编译器式分层。** li 的 Rust 代码按 lexer / parser / sema / IR / codegen / VM 切分，每层职责单一；我们的 Rust core 只有 `engine/` 与 `storage/` 两组，更多逻辑在 JS 层，`lib/sql.js` 一个文件就承担了词法、语法、计划与执行。文档量差距也主要来自"语言规范 / 运行时"这类体系化章节。

**两者不可直接比较的部分。** li 的 26.9k 行 Rust 是编译器本身；我们的 3.4k 行 Rust 只是存储引擎，其余大量能力在 JS。用"Rust 行数"衡量完成度会误判。

## 已采取的行动

- 新增 [架构总览](architecture.md)：分层图、目录地图、写路径 / 读路径、引擎选择、构建与测试分层，补上"代码怎么组织"这一块的缺口。
- 新增 [XQL 语言参考](xql-language.md)：把 vendored 的 `lib/xql` 从源码整理成正式语言文档。
- 分层问题不在短期内重写 `lib/sql.js`，而是先在架构文档里明确 parser / executor 的边界与测试锚点，后续迭代按边界拆分。

## 维护方式

这张表只在**双方仓库都有显著变化**时更新，避免为对比而对比。统计数据请注明日期与统计口径（跟踪文件数取 `git ls-files`，测试行数取 `test/` 下 `*.js` 的 `wc -l`）。
