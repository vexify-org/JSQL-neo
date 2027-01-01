# Vulnerability Report Format

> Applies to **v6.12.0**.

Security reports can be sent in English or Chinese. The mailbox is machine-filtered:
**only fully matching emails are accepted, everything else is ignored silently.**

- Recommended address: **vbot@tinkmail.me**
- The parser is strict about the subject line, field names and step numbering.
- When in doubt, keep field names and severity values in English; the field
  content itself may be Chinese.

## English format

**Subject**

```
[JSQL-neo Vulnerability Report] <one-line vulnerability title>
```

**Body (required fields)**

```
Vulnerability Title: <one-line description>
Severity: <CRITICAL | HIGH | MEDIUM | LOW>
Affected Version: <e.g. v6.10.0+ or latest>
Vulnerability Type: <SQL Injection / Broken Access Control / Information Disclosure / DoS / Logic Error / Other>
Component/Module: <engine / wasm / native / api / cli / other>
Description: <detailed explanation including root cause>
Reproduction Steps:
1. <step 1>
2. <step 2>
3. <...>
Expected Behavior: <what should happen>
Actual Behavior: <what actually happened>
Security Impact: <impact / scope of harm>
Fix Suggestion: <optional, suggested fix>
Reporter: <name or nickname>
Contact: <email / Telegram / other>
```

## Chinese Reports

The subject stays unchanged and still starts with `[JSQL-neo Vulnerability Report]`; keep the English field names from above,
while the values may be written in Chinese. This way both Chinese and English reports pass the same validation.

```
Subject: [JSQL-neo Vulnerability Report] <one-line vulnerability title>

Body:
Vulnerability Title: <one-line description>
Severity: <CRITICAL | HIGH | MEDIUM | LOW>
Affected Version: <e.g. v6.10.0+ or latest>
Vulnerability Type: <SQL Injection / Broken Access Control / Information Disclosure / DoS / Logic Error / Other>
Component/Module: <engine / wasm / native / api / cli / other>
Description: <detailed explanation including root cause>
Reproduction Steps:
1. <step 1>
2. <step 2>
3. <...>
Expected Behavior: <what should happen>
Actual Behavior: <what actually happened>
Security Impact: <impact / scope of harm>
Fix Suggestion: <optional, suggested fix>
Reporter: <name or nickname>
Contact: <email / Telegram / other>
```

## Validation rules

Only emails that satisfy **all** of the following are accepted:

| Rule | Detail |
| --- | --- |
| Subject prefix | Starts with `[JSQL-neo Vulnerability Report]` |
| Severity | One of `CRITICAL` / `HIGH` / `MEDIUM` / `LOW` |
| Required fields | Every field above is present |
| Reproduction steps | Numbered lines start with `1.`, `2.`, `3.` … |
| Field shape | `Field Name: value` on its own line |

Anything else — plain questions, missing severity, unnumbered steps, a different
subject — is discarded. If you are unsure whether a message was accepted, send it
again in the exact format rather than opening a public issue.

## What happens next

Reports are acknowledged by email, triaged by the maintainers, and handled per
[SECURITY.md](../SECURITY.md). Please do not disclose the issue publicly until a
fixed release is available and an advisory has been published.
