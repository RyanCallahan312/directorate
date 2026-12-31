---
"@rc312/opencode-directorate": minor
---

Run independent reviews on multiple OpenCode servers at the same time, even in the same repository. Servers coordinate startup maintenance and settings saves. Each review and session keeps one writer until pending commits finish.

**Upgrading:** Stop older Directorate servers before upgrading. Keep each live review and its child sessions on the server that started it. On storage shared across hosts, a remote claim stays active until released. After a crash, retry on the original host to reclaim abandoned claims.
