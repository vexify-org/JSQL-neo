# Security Policy

## Supported versions

| Version   | Supported |
| --------- | --------- |
| 6.12.x    | Yes       |
| < 6.12.x  | No        |

Only the latest 6.12.x release receives security fixes. Everything below 6.12.0
— including 6.11.x, 6.10.x, 6.9.x and 5.x — is unsupported; please upgrade before reporting an
issue that may already be fixed.

## Reporting a vulnerability

**Do not open a public issue for security vulnerabilities.**

### Email (recommended)

Send your report to **vbot@tinkmail.me** using exactly the format described in
[doc/vuln-report-format.md](doc/vuln-report-format.md) (English and Chinese are
both accepted). The mailbox is machine-filtered: a message is only accepted when
the subject starts with `[JSQL-neo Vulnerability Report]`, the severity is
`CRITICAL`/`HIGH`/`MEDIUM`/`LOW`, every required field is present and reproduction
steps are numbered. Anything else is ignored.

### GitHub private advisory

https://github.com/vexify-org/JSQL-neo/security/advisories/new

If neither channel works, email **support@vexify.top** or contact the maintainer
[@vexify-root](https://github.com/vexify-root) on GitHub and ask for a private
channel before sharing details. Do not open a public issue.

Please include:

- Affected version and commit/tag
- Operating system, architecture, Node.js version, and engine (native, WASM, or JS)
- A minimal reproduction or proof of concept
- Impact and attack surface (for example: protocol server, plugin loading,
  `postinstall` download, SQL parser, native module)
- Any known mitigations or workarounds

## What to expect

- We aim to acknowledge reports within 72 hours.
- We will confirm the affected versions and assess severity.
- We will keep you informed of remediation progress and coordinate disclosure.
- We aim to release a fix within 30 days for high-severity issues, sooner when
  practical. Complex issues may take longer; we will explain the timeline.

Please give us a reasonable window to fix the issue before public disclosure.
We will credit reporters in the advisory unless you prefer to remain anonymous.

## Scope

In scope:

- SQL execution, parsing, and storage engine behavior
- MySQL, PostgreSQL, MongoDB, and Redis protocol servers
- Authentication, access control, and cross-database isolation
- Plugin and JavaScript module sandboxing
- Native module loading and the `postinstall` download/verification path
- Denial of service caused by untrusted network input

Out of scope:

- Vulnerabilities in third-party dependencies (report them upstream; we will
  update when a fixed release is available)
- Attacks that require a trusted local user to run arbitrary code or modify the
  database files directly
- Social engineering, physical access, or compromised maintainer accounts
- Missing security headers on documentation-only sites
- Reports generated solely by automated scanners without a demonstrated impact

## Safe harbor

We support good-faith security research. If you follow this policy, do not
access or modify other users' data, do not disrupt production systems, and do
not disclose the issue publicly before a fix is available, we will not pursue
legal action and will work with you on disclosure.

## Security practices

- Release assets are published with `SHA256SUMS`; the installer verifies the
  checksum and fails closed — an unverified addon is never loaded.
- Native downloads target the official GitHub release host
  (`github.com/vexify-org/JSQL-neo/releases`). No third-party mirror is built
  in. A mirror/proxy is used **only** when the operator explicitly sets
  `JSQL_GHPROXY` (comma-separated `https://…/` prefixes, tried in order).
  - `JSQL_GHPROXY_TOKEN`, if set, is sent as `Authorization: Bearer <token>`
    **only** to those configured proxy origins — never to `github.com` — and
    the header is dropped on cross-origin redirects.
  - Redirects are restricted to `http(s)` targets (max 5 hops), download size
    is capped, and every candidate — direct or proxied — must match the
    published `SHA256SUMS` before it is installed.
- JavaScript modules and user-defined functions run in a restricted sandbox by
  default. Full host access requires explicit opt-in via
  `JSQL_ALLOW_UNSAFE_MODULES=1` or `JSQL_ALLOW_UNSAFE_UDF=1`.
  - **Danger:** `JSQL_ALLOW_UNSAFE_UDF=1` executes registered function source
    with `new Function`, granting full Node.js host access (filesystem, network,
    `require`, `process`). Any code that can register a UDF can then execute
    arbitrary commands. **Never set it in production, CI globals, or `.env`
    files.** Keep it unset unless you fully trust every function source and
    need closure/host capabilities. The same caution applies to
    `JSQL_ALLOW_UNSAFE_MODULES=1`.
- Native module downloads are verified against `SHA256SUMS` and fail closed.
  `JSQL_ALLOW_UNVERIFIED_NATIVE=1` disables that integrity check entirely and
  will install and load an unauthenticated binary — **a supply-chain risk**.
  Do not set it in production; prefer pinning `JSQL_NATIVE_SHA256=<64-hex>`
  if a release lacks a checksum.
- Protocol servers enforce message-size limits and per-database access checks.

See [CONTRIBUTING.md](CONTRIBUTING.md) for development and testing guidance.
