# Vulnerability Report Format

> 适用于 **v6.10.5**。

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

## 中文报告

主题保持不变，仍以 `[JSQL-neo Vulnerability Report]` 开头；字段名请保留上面的英文，
值可以写中文。这样中英文报告都能通过同一套校验。

```
主题：[JSQL-neo Vulnerability Report] <一句话漏洞标题>

正文：
Vulnerability Title: <一句话描述>
Severity: <CRITICAL | HIGH | MEDIUM | LOW>
Affected Version: <例如 v6.10.0+ 或 latest>
Vulnerability Type: <SQL Injection / Broken Access Control / Information Disclosure / DoS / Logic Error / Other>
Component/Module: <engine / wasm / native / api / cli / other>
Description: <详细说明，包含根因>
Reproduction Steps:
1. <第一步>
2. <第二步>
3. <……>
Expected Behavior: <预期行为>
Actual Behavior: <实际行为>
Security Impact: <影响范围与危害>
Fix Suggestion: <可选，建议修复方式>
Reporter: <姓名或昵称>
Contact: <邮箱 / Telegram / 其他>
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
