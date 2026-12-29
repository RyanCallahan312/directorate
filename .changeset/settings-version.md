---
"@rc312/opencode-directorate": minor
---

Record a schema `version` in settings files. Files without one still load, and a file from a newer version is refused instead of overwritten. Directorate 0.6.1 and earlier cannot read a file with a `version`, so update everyone who shares a project's settings before committing it.
