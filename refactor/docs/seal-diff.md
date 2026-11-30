# Seal diff

## From capture to review regions

Capture decodes Git's tracked changes with `RawDiff`; synthetic changes such as untracked files already supply a path and patch. `assemble` measures the original pieces, writes the kept patch, and records positions in that kept patch. Capture passes those positions and the exact patch text to `buildRegions`, and stores the file entries, patch and regions. Views use the region's section and hunk positions to render and count the old and new sides; they do not parse a path out of a printed patch header.

## Raw diff ingress

The input is `git diff --raw -z -p`, following the raw/patch split in OpenCode's `packages/core/src/vcs/patch.ts`. The first double NUL separates records from patch text. Git's raw paths are unquoted; take them literally, with an old and a current path for renames and copies. The order, not the spelling of a printed header, associates a section with a record. A regular file changing to a symlink or the reverse consumes two sections. Missing required paths or the wrong number of sections fail decoding. There is no encoder.

A section starts on the literal `diff --git ` prefix. Hunk body lines start with a space, `+`, `-`, or `\`, so a body line containing `diff --git` does not start a section. When Directorate writes a header (for example a withheld or synthetic patch), the path is display-only. Double quotes, backslashes, ASCII control characters and spaces trigger JSON-style quoting; those display strings are never read back for identity.

## Unified hunk coordinates

An `@@` header with supported unified syntax gives separate old and new start lines; counts and trailing function context are not needed to read those starts. The scan still treats any `@@` prefix as a geometry boundary, using zero when the starts cannot be read. Within a hunk, `+` consumes a new line, `-` consumes an old line, a leading space consumes one on each side, and anything else (including the no-final-newline marker) consumes neither.

File, section, and hunk patch positions are one-based, and patch ends are inclusive. A hunk starts at its own header and closes before the next hunk or section, or at the end of its file. In a typechange each section has its own header and line counters. The first region chunk includes the `@@` line in its patch limit, not in its source counts. A removal-only chunk uses the hunk's initial new-side anchor even if prior chunks have advanced the current new-side line.

## Kept patch and stored entry

File entries store identity, status, exclusions and original change counts, not the file's or its hunks' patch offsets. A path exclusion on the current name wins over an exclusion on the old name, and a binary marker supplies the fallback withholding reason. A binary patch has binary status; a modified patch without original hunks is a mode change. A stub replaces all the original content for a withheld file. Other lines are kept as-is, and nonempty assembled text ends in LF. Withheld files have no regions; a visible file with no hunks has a single metadata region with zero source coordinates. A visible hunk has one region per chunk of at most 400 patch lines.

## Region key bytes

The exact SHA-256 input is the section prologue without `index ` lines, a NUL, the hunk header (empty for metadata), a NUL, and the inclusive chunk text joined with LF. The prologue stops before the section's first hunk, so editing an earlier hunk does not change a later hunk's key. Re-hashing blob IDs in a hunk's prologue leaves its key unchanged; a mode change in the same prologue changes it. A metadata region still hashes the full file span as its chunk, including any `index ` lines, even though its prologue omits them.

## Preservation checks

The temporary `test/seal-diff-equivalence.test.ts` in `6ca916e293601fdb2be211e9627c9bf4b3e0c840` runs 10,000 cases each with seeds `w1-e/patch-geometry-v1` and `w1-e/raw-path-sections-v1`. The first compares the kept text, assembled files and all Region fields, including keys. The second compares decoded pieces or the exact failure message. The retained `test/seal-diff.test.ts` runs on both `sem-base` (where `RawDiff` still lives in `diff.ts`) and the replacement. Baseline negatives cover consuming one typechange section, taking printed paths, dropping old-path withholding, counting after redaction, including index IDs in hunk keys, taking the first section's prologue for every hunk, stripping index IDs from metadata bodies, advancing a removal-only anchor, and using a 401-line chunk limit.
