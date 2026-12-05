# Governance

This document describes how JSQL-NEO is maintained. It is intentionally lightweight — the project is small and prefers working code over process.

## Roles

| Role | Responsibilities |
| --- | --- |
| **Maintainer** | Merge rights, release tagging, security response, final call on breaking changes. Listed in [.github/CODEOWNERS](.github/CODEOWNERS). |
| **Contributor** | Anyone who opens an issue or pull request. No special access required. |
| **Release manager** | Rotates per release; a maintainer who runs `scripts/release.js`, pushes the tag and verifies npm / PyPI / native assets. |

Maintainer accounts are listed in [CONTRIBUTORS.md](CONTRIBUTORS.md) and enforced through `CODEOWNERS`.

## Decisions

- **Lazy consensus** is the default: a pull request with no objection from a code owner for five working days may be merged.
- **Breaking changes** require explicit approval from at least two maintainers and a `breaking` label; they are batched into a minor or major release and documented in `CHANGELOG.md`.
- **Security fixes** are handled privately per [SECURITY.md](SECURITY.md); public details land after a release containing the fix.
- **Disagreements** are resolved by discussion on the issue or PR. If consensus fails, the release manager decides and records the reasoning in the PR.

## Pull requests

1. Every behavioural change needs a test; bug fixes add a `test/issue-*.test.js` regression anchor.
2. All checks in `.github/workflows/` must pass before merge.
3. User-facing changes update `CHANGELOG.md` and the relevant page under `doc/`.
4. At least one code owner review is required; CODEOWNERS protects `/nativesrc/`, `/lib/`, `/scripts/` and `/.github/`.

## Releases

Releases follow [doc/release.md](doc/release.md): `scripts/release.js` prepares the metadata, `check:release` gates it, a `vX.Y.Z` tag triggers npm publish and the native build matrix. Pre-releases use `vX.Y.Z-fix.N` and the npm `fix` channel; they never move `latest`.

## Becoming a maintainer

Sustained contributors (roughly ten meaningful merged PRs, or ownership of a subsystem plus review participation) may be nominated by a maintainer. Nomination requires approval from two existing maintainers and a two-week comment window. Maintainers who are inactive for six months are moved to emeritus at their request or by consensus; emeritus status is reversible.

## Changes to this document

Amendments follow the same lazy-consensus rule and are recorded in `CHANGELOG.md` under the `Unreleased` section.
