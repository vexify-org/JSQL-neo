# User Instruction Memory

This file records user instructions, preferences, and teachings for reference in future interactions.

## Format

### User Instruction Entry
User instruction entries should follow this format:

[User Instruction Summary]
- Date: [YYYY-MM-DD]
- Context: [Mentioned scenario or time]
- Instructions:
  - [Content of user teaching or instruction, described line by line]

### Project Knowledge Entry
Entries discovered by the Agent during task execution should follow this format:

[Project Knowledge Summary]
- Date: [YYYY-MM-DD]
- Context: Discovered by Agent while performing [specific task description]
- Category: [Operations & Deployment|Build Methods|Testing Methods|Troubleshooting & Debugging|Workflow & Collaboration|Environment Configuration]
- Instructions:
  - [Specific knowledge points, described line by line]

## Deduplication Strategy
- Before adding a new entry, check for similar or identical instructions.
- If a duplicate is found, skip the new entry or merge it with the existing one.
- When merging, update the context or date information.
- This helps avoid redundant entries and keeps the memory file tidy.

## Entries

[User Instruction Summary]
- Date: 2026-11-21
- Context: The user asked to simplify the commit and release workflow
- Instructions:
  - After finishing changes, push directly to the main branch from now on; no new branches and no PR flow.

[Project Knowledge Summary]
- Date: 2026-11-21
- Context: Discovered by Agent while fixing issues #162-#179
- Category: Environment Configuration
- Instructions:
  - This environment does not ship node/npm/git/gpg/curl preinstalled and they must be installed via apt-get; the Node version is v22.
  - The native module lives at `native/jsql-neo-native.node`; when missing, run `JSQL_NATIVE_DOWNLOAD=1 node postinstall.js` to download it from the GitHub Release and verify it with SHA256.
  - `npm test` depends on curl (the star-nag test) and the native module; the full test suite should be run once both are in place.

[User Instruction Summary]
- Date: 2026-11-21
- Context: Release cadence requirement
- Instructions:
  - Tag once every 5 issues fixed, bumping the patch version by 1; do not cut a release after only 1-2 fixes.
