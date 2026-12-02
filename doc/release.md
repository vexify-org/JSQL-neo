# 发版流程

> 两条线：正式版 `vX.Y.Z`，预发布 `vX.Y.Z-fix.N`。预发布**不会**移动 npm 的 `latest`。

## 一条命令准备一个版本

```bash
node scripts/release.js 6.10.3           # 正式版
node scripts/release.js 6.10.3-fix.1     # 预发布
node scripts/release.js 6.10.3 --date 2026-12-05
```

它会原子地完成四件事（先全部校验，任一项不满足就**一个文件都不写**）：

1. `package.json` / `index.js` / `README.md` 三处版本标记；
2. 把 `CHANGELOG.md` 的 `[Unreleased]` 正文转正成本版本章节，并重置空段；
3. 横幅的 release 字样跟着版本走 —— `-fix.1` 等预发布 → `prerelease`，正式版 → `stable release`；
4. 打印下一步的 `git add/commit/tag/push` 命令。

**不会**自动 commit / tag / push —— 那些是外部动作，确认后手动执行。

## 必跑的门禁

```bash
npm run check:release
```

校验：三处版本标记一致、CHANGELOG 含当前版本章节、预发布未标 stable、tag 与 `package.json` 完全一致。
已接进 `npm test` / `test:all` 和 `publish.yml` 的发布前一步 —— 漏写章节或标注错误，包发不出去。

## 通道规则

| 形态 | tag 示例 | npm dist-tag | GitHub Release |
| --- | --- | --- | --- |
| 正式版 | `v6.10.3` | `latest` | stable |
| 预发布 | `v6.10.3-fix.1` | `fix` | pre-release |
| 历史 beta | `v6.7.0-beta.2` | `beta` | pre-release |

```bash
npm i jsql-neo@latest   # 只跟正式版
npm i jsql-neo@fix      # 提前试用修复版
```

tag 必须写成 `vX.Y.Z` 或 `vX.Y.Z-(alpha|beta|rc|fix).*`，且与 `package.json` 的版本完全一致，否则
`publish.yml` 在第一个 job 就失败。发布前还会查询 npm，**同版本已存在则自动跳过**发布步骤（不会红）。

## tag 之后自动发生什么

```bash
git tag v6.10.3
git push origin v6.10.3
```

- **Publish to npm** —— 按上表选择 dist-tag，OIDC provenance 签名；
- **Build native** —— 产出 6 个 `.node`（Linux x64 gnu/musl、macOS arm64/x64、Windows x64/arm64），
  外加 `jsql-neo-wasm.zip`、`jsql-neo.d.ts`、`jsql-neo-package.json`、`SHA256SUMS`，一次性挂到 Release；
- **Dispatch Release** —— 通知下游仓库。

Linux ARM（arm64-gnu / arm64-musl / armv7）**不再**提供预编译产物，这两个平台的用户自动回退到 WASM / 纯 JS 引擎。

## 补发历史版本的产物

tag 已经存在但 Release 缺产物时，用 `repository_dispatch` 触发重建（只需要 `contents:write`，
比 Actions 的 `workflow_dispatch` 少一个 `actions:write` 权限）：

```bash
gh api -X POST repos/vexify-org/JSQL-neo/dispatches \
  -f event_type=backfill-native \
  -f 'client_payload[tag]=v6.10.1' \
  -f 'client_payload[source_ref]=f5236ebf67e414901c94ffbbac6708ead47806d8'
```

`source_ref` 必须是 **40 位完整 SHA**（短 SHA 会被 `actions/checkout` 当成分支名而失败）。
workflow 按 `source_ref` 检出旧代码构建，再把产物挂到 `tag` 对应的 Release 上。

## 收口条件

- `[Unreleased]` 只剩「准备发布」的条目；
- 没有已知的静默错值类问题（结果不对但不报错的那种优先于崩溃）；
- `doc/` 里的能力描述与实现一致（尤其是「不支持 / 未实现」要写清楚）；
- `npm run check:release` → PASS，`npm test` / `test:all` 全绿。
