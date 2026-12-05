# Support

## Where to get help

| I need… | Go to |
| --- | --- |
| To learn the API / SQL / CLI | [Documentation index](doc/index.md) · [Quick start](doc/quick-start.md) |
| To ask "how do I…" | [Open a question](https://github.com/vexify-org/JSQL-neo/issues/new?template=question.yml) |
| To report a bug | [Bug report](https://github.com/vexify-org/JSQL-neo/issues/new?template=bug_report.yml) |
| To request a feature | [Feature request](https://github.com/vexify-org/JSQL-neo/issues/new?template=feature_request.yml) |
| To reach a human privately | **support@vexify.top** |
| To report a vulnerability | **Privately** via [SECURITY.md](SECURITY.md) — never a public issue |
| Plugin help (`install-systemd`, …) | [vexify-org/jsql-plugins](https://github.com/vexify-org/jsql-plugins) |

Email is best for private or account-specific matters; technical questions belong in an issue so the answer helps everyone.

Primary address: **support@vexify.top** — alternates: `vexify@qq.com`,
`vexify@foxmail.com`, `vexify@tinkmail.me`.

Search [existing issues](https://github.com/vexify-org/JSQL-neo/issues?q=is%3Aissue) before opening a new one. Duplicates are closed with a link to the original.

## Supported versions

| Version | Status |
| --- | --- |
| Latest `6.x` release | Supported — bug fixes and security fixes |
| Older `6.x` releases | Best effort; upgrade first, then re-test |
| `5.x` and older | Unsupported |

Check your version with `jsql --version` or `npm ls jsql-neo`.

## What to include

A useful report contains: exact version, engine (`Database` / `NativeJSQL` / `JSQL` / server), OS and architecture, Node version, a minimal reproduction, and the full error output with secrets removed. Issues without a reproduction are usually left waiting for one.

## Response expectations

This is a community-maintained project without a commercial SLA. Maintainers triage new issues weekly; security reports are handled first (see [SECURITY.md](SECURITY.md)). A "no response" usually means the report lacks a reproduction or is out of scope — a polite ping after seven days is fine.

## Not supported here

- Debugging your application code unrelated to JSQL-NEO
- Hosting, backups or operations of your deployment
- Recovery of data lost because `stop()` was never called (see the WAL notes in [architecture.md](doc/architecture.md))
