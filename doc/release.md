# Release Process

> Two tracks: stable releases `vX.Y.Z` and prereleases `vX.Y.Z-fix.N`. Prereleases **do not** move npm's `latest`.

## Prepare a Version with One Command

```bash
node scripts/release.js 6.10.3           # stable release
node scripts/release.js 6.10.3-fix.1     # prerelease
node scripts/release.js 6.10.3 --date 2026-12-05
```

It atomically does four things (all validations run first; if any one fails, **not a single file is written**):

1. Update the version markers in `package.json` / `index.js` / `README.md`;
2. Promote the `[Unreleased]` body of `CHANGELOG.md` into a section for this version and reset the empty section;
3. Make the release wording in the banner follow the version — prereleases such as `-fix.1` → `prerelease`, stable releases → `stable release`;
4. Print the `git add/commit/tag/push` commands for the next step.

It does **not** automatically commit / tag / push — those are external actions, run them manually after confirming.

## Mandatory Gates

```bash
npm run check:release
```

Checks: the three version markers agree, the CHANGELOG contains a section for the current version, prereleases are not marked stable, and the tag exactly matches `package.json`.
It is already wired into `npm test` / `test:all` and into the pre-publish step of `publish.yml` — a missing section or a wrong label means the package cannot be published.

## Channel Rules

| Form | Tag example | npm dist-tag | GitHub Release |
| --- | --- | --- | --- |
| Stable | `v6.10.3` | `latest` | stable |
| Prerelease | `v6.10.3-fix.1` | `fix` | pre-release |
| Historical beta | `v6.7.0-beta.2` | `beta` | pre-release |

```bash
npm i jsql-neo@latest   # stable releases only
npm i jsql-neo@fix      # try fix releases early
```

Tags must be written as `vX.Y.Z` or `vX.Y.Z-(alpha|beta|rc|fix).*` and exactly match the version in `package.json`, otherwise
`publish.yml` fails in its very first job. Before publishing it also queries npm, and **if the same version already exists it automatically skips** the publish step (without failing).

## What Happens Automatically After Tagging

```bash
git tag v6.10.3
git push origin v6.10.3
```

- **Publish to npm** — picks the dist-tag from the table above, signs with OIDC provenance;
- **Build native** — produces 6 `.node` files (Linux x64 gnu/musl, macOS arm64/x64, Windows x64/arm64),
  plus `jsql-neo-wasm.zip`, `jsql-neo.d.ts`, `jsql-neo-package.json`, `SHA256SUMS`, all attached to the Release in one go;
- **Dispatch Release** — notifies downstream repositories.

Linux ARM (arm64-gnu / arm64-musl / armv7) **no longer** gets prebuilt artifacts; users on those platforms automatically fall back to the WASM / pure JS engines.

## Backfilling Artifacts for Historical Versions

When the tag already exists but the Release is missing artifacts, trigger a rebuild with `repository_dispatch` (it only needs `contents:write`,
one fewer permission than Actions' `workflow_dispatch`, which requires `actions:write`):

```bash
gh api -X POST repos/vexify-org/JSQL-neo/dispatches \
  -f event_type=backfill-native \
  -f 'client_payload[tag]=v6.10.1' \
  -f 'client_payload[source_ref]=f5236ebf67e414901c94ffbbac6708ead47806d8'
```

`source_ref` must be a **full 40-character SHA** (a short SHA is treated as a branch name by `actions/checkout` and fails).
The workflow checks out the old code at `source_ref` and builds, then attaches the artifacts to the Release corresponding to `tag`.

## Closing Conditions

- `[Unreleased]` contains only "ready to release" entries;
- No known silent wrong-value issues remain (wrong results without errors take priority over crashes);
- Capability descriptions in `doc/` match the implementation (especially "not supported / not implemented" must be stated clearly);
- `npm run check:release` → PASS, and `npm test` / `test:all` are all green.
