# Comparison: JSQL-NEO vs the Li language (li)

> Corrected on **2026-12-18**, both sides measured against `main` of that day.
>
> **Correction note**: an earlier version of this document described li as "a Rust-implemented compiler (Rust ~26.9k lines)" and then inferred from that in later revisions that "li is larger" — both claims were wrong. li is a **scripting language implemented in C++20**, with **0 lines of Rust**, version **v0.1.1**, and a measured source size far smaller than JSQL-NEO. The table below has been fully rewritten based on measurements of the repositories.
>
> - JSQL-NEO: this repository's `main` (504 tracked files)
> - li: [LiStudioorg/li](https://github.com/LiStudioorg/li) `7803e2f` (88 tracked files)

The two have different positioning: JSQL-NEO is an **embedded database + multi-protocol service + full-stack delivery**, while li is a **Chinese-first, pure-JIT scripting language** (`li source.li` compiles directly to memory and executes, producing no binary and no self-hosting). The comparison below looks only at engineering metrics and does not imply functional substitutability.

| Dimension | JSQL-NEO | li | Verdict |
| --- | --- | --- | --- |
| Implementation language | JS ~49.5k + Rust ~4.9k + TS ~0.7k lines | C++20; **0** lines of Rust | Cannot be compared by "Rust line count" |
| Source size (excluding tests) | ~55.1k lines | ~7.8k lines (`src/`; ~9.7k including tests) | JSQL-NEO |
| Tests | ~39.8k lines | ~1.8k lines | JSQL-NEO |
| Documentation | ~3.2k lines | ~1.6k lines, covering syntax / build / package management / release | JSQL-NEO (the old version claimed li led on docs; the conclusion is reversed) |
| CI | 4 workflows, three platforms × Node 18/20/22/24 | 1 workflow (`release.yml`) | JSQL-NEO |
| Repository size | 504 tracked files | 88 tracked files | JSQL-NEO |
| Delivery forms | npm package, CLI, TUI, Web UI, WASM, browser example, native module, ORM example | Language implementation, official libraries (`libs/`), examples, install scripts | JSQL-NEO (productization) |
| Code layering | Rust core + JS compatibility layer + multi-protocol service; `lib/sql.js` is a heavy single file | Clear layering in `lexer` / `parser` / `sema` / `hir` / `jit` / `gc`, implemented as a single C++ codebase | li slightly better |
| Covered scenarios | Node, browser WASM, CLI, TUI, Web UI, four database protocols, native modules | JIT compilation and execution of a Chinese scripting language, plus official libraries | JSQL-NEO (breadth of scenarios) |

## How to Read This Table

**The lead comes from delivery forms and regression density.** The same engine is packaged as an npm package, CLI, TUI, Web UI, WASM, and four Wire Protocols, and every fix is captured as a `test/issue-*.test.js`, so the source size, test size, and scenario coverage are naturally larger. This measures "engineering breadth", not single-point performance.

**li's advantage is layering, not size.** It splits lexer / parser / sema / hir / jit / gc into independent modules, bringing a whole language's JIT to life in 32 source files and about 7.8k lines; our Rust core has only `engine/` and `storage/` groups, with more logic piled into the JS layer, and a single file `lib/sql.js` handles lexing, parsing, planning, and execution. This is a real architectural gap, unrelated to line counts.

**What cannot be compared directly.** li has no self-hosting, no Wire Protocol, and is not a database; we do not implement a language front end. Any conclusion about "who is stronger" must first specify the dimension.

## Data Methodology

- Line counts are taken with `git ls-files` + `wc -l`, excluding `node_modules/`, `target/`, `dist/`, and binaries.
- Source size excludes `test/`; test lines are counted separately.
- Language determination comes from build files: JSQL-NEO's `Cargo.toml` / `package.json`, and for li its `Makefile` uses `-std=c++20` with 0 `.rs` files in the whole repository.
- Re-verify the commit and date before citing any number — this document has already once described a C++ project as a Rust compiler because it reused an old snapshot, and thereby got the size relationship backwards.

## Actions Taken

- Added [Architecture Overview](architecture.md): layer diagram, directory map, write path / read path, engine selection, build and test layers — filling the gap on "how the code is organized".
- Added [XQL Language Reference](xql-language.md): turned the vendored `lib/xql` into a proper language document based on its source.
- For the layering issue, we will not rewrite `lib/sql.js` in the short term; instead we first document the parser / executor boundary and test anchors in the architecture doc, and split along that boundary in later iterations.

## Maintenance

This table is updated only when **both repositories have significant changes**. Every number must state the commit, measurement date, methodology, and implementation language; for cross-language comparisons, verify the language composition first, then discuss line counts.
