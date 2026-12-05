import { afterEach, test } from "bun:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { Effect, Schema } from "effect";

import { assemble, buildRegions } from "../../src/seal/diff.ts";
import { RawDiff } from "../../src/seal/raw-diff.ts";
import type { Piece } from "../../src/seal/raw-diff.ts";
import { runPromise, verifyLogs } from "../logs.ts";

afterEach(verifyLogs);

const decodeRaw = Schema.decodeSync(RawDiff);

const digest = (...parts: string[]) =>
  createHash("sha256").update(parts.join("\0")).digest("hex");

const regionsOf = ({ files, text }: ReturnType<typeof assemble>) =>
  runPromise(buildRegions(files, text).pipe(Effect.provide(NodeCrypto.layer)));

test("raw records keep literal paths and take sections in order regardless of printed names", () => {
  const typechange = [
    "diff --git a/false b/false",
    "deleted file mode 120000",
    "diff --git a/another b/another",
    "new file mode 100644",
    "@@ -0,0 +1 @@",
    "+diff --git a/not-a-header b/not-a-header",
  ];

  const rename = ["diff --git a/wrong b/wrong", "similarity index 100%"];
  const oldPath = "sub/old\té.ts";
  const path = "sub/new\nname.ts";

  const raw = [
    ":120000 100644 1 2 T",
    "sub/link",
    ":100644 100644 4 4 R100",
    oldPath,
    path,
    "",
    [...typechange, ...rename, ""].join("\n"),
  ].join("\0");

  assert.deepEqual(decodeRaw(raw), [
    { code: "T", lines: typechange, path: "sub/link" },
    { code: "R", lines: rename, oldPath, path },
  ]);
  assert.throws(
    () => decodeRaw(":100644 100644 1 2 M"),
    /git raw diff record is missing a path/u
  );
});

test("withholding uses both raw paths and keeps original counts before laying out stubs", async () => {
  const binaryHeader = "diff --git a/bin b/bin";
  const visible = ["diff --git a/live b/live", "@@ -0,0 +1 @@", "+value"];

  const redacted = assemble([
    {
      code: "M",
      lines: ["diff --git a/public b/public", "@@ -1 +1 @@", "-old", "+new"],
      oldPath: "folder with space/.env",
      path: "public",
    },
    {
      code: "A",
      lines: [binaryHeader, "GIT binary patch", "payload"],
      path: "bin",
    },
    { code: "M", lines: visible, path: "live" },
  ]);

  const kept = [
    'diff --git "a/folder with space/.env" b/public',
    "# directorate: content withheld ([REDACTED] secret-like path: content withheld)",
    binaryHeader,
    "# directorate: content withheld (binary)",
    ...visible,
  ];

  assert.deepEqual(redacted.lines, kept);
  assert.equal(redacted.text, [...kept, ""].join("\n"));
  assert.deepEqual(
    redacted.files.map((file) => [
      file.entry.status,
      file.entry.added,
      file.entry.removed,
      file.patchStart,
      file.patchEnd,
    ]),
    [
      ["modified", 1, 1, 1, 2],
      ["binary", 0, 0, 3, 4],
      ["modified", 1, 0, 5, 7],
    ]
  );
  const regions = await regionsOf(redacted);

  assert.deepEqual(
    regions.map((r) => [
      r.id,
      r.file,
      r.sectionStart,
      r.patchStart,
      r.patchEnd,
    ]),
    [["R1", "live", 5, 6, 7]]
  );
  assert.deepEqual(assemble([]), { files: [], lines: [], text: "" });
});

test("region keys omit hunk index IDs, isolate section headers, and hash the full metadata body", async () => {
  const header = "diff --git a/link b/link";
  const first = "@@ -1 +0,0 @@";
  const second = "@@ -0,0 +1 @@";
  const later = "@@ -0,0 +9 @@";
  const metadataHeader = "diff --git a/script b/script";

  const patches = (index: string, mode: string, body: string): Piece[] => [
    {
      code: "T",
      lines: [
        header,
        "deleted file mode 120000",
        index,
        first,
        "-link",
        header,
        `new file mode ${mode}`,
        index,
        second,
        body,
        later,
        "+later",
      ],
      path: "link",
    },
    {
      code: "Z",
      lines: [metadataHeader, index, "old mode 100644", "new mode 100755"],
      path: "script",
    },
  ];

  const regions = (index: string, mode: string, body: string) => {
    const assembled = assemble(patches(index, mode, body));
    assert.deepEqual(
      assembled.files.map((f) => f.entry.status),
      ["modified", "mode"]
    );

    return regionsOf(assembled);
  };

  const base = await regions("index old..new", "100644", "+body");
  const rehashed = await regions("index other..ids", "100644", "+body");
  const moved = await regions("index old..new", "100755", "+edit");

  assert.deepEqual(
    base.map((r) => r.key),
    [
      digest(`${header}\ndeleted file mode 120000`, first, `${first}\n-link`),
      digest(`${header}\nnew file mode 100644`, second, `${second}\n+body`),
      digest(`${header}\nnew file mode 100644`, later, `${later}\n+later`),
      digest(
        `${metadataHeader}\nold mode 100644\nnew mode 100755`,
        "",
        `${metadataHeader}\nindex old..new\nold mode 100644\nnew mode 100755`
      ),
    ]
  );
  assert.deepEqual(rehashed.slice(0, 3), base.slice(0, 3));
  assert.notEqual(rehashed[3]?.key, base[3]?.key);
  assert.deepEqual(
    moved.map((r, i) => r.key === base[i]?.key),
    [true, false, false, true]
  );
  const edited = await regions("index old..new", "100644", "+edit");
  assert.equal(edited[2]?.key, base[2]?.key);
  assert.deepEqual(
    base.map((r) => [r.sectionStart, r.patchStart, r.patchEnd]),
    [
      [1, 4, 5],
      [6, 9, 10],
      [6, 11, 12],
      [undefined, 13, 16],
    ]
  );
});

test("a removal-only continuation stays at the hunk anchor without resetting line counters", async () => {
  const assembled = assemble([
    {
      code: "M",
      lines: [
        "diff --git a/large b/large",
        "@@ -10,799 +20 @@",
        "+first",
        ...Array.from({ length: 798 }, () => "-removed"),
        "\\ No newline at end of file",
      ],
      path: "large",
    },
  ]);

  const regions = await regionsOf(assembled);

  assert.deepEqual(
    regions.map((r) => [
      r.patchStart,
      r.patchEnd,
      r.oldLine,
      r.newLine,
      r.newStart,
      r.newEnd,
    ]),
    [
      [2, 401, 10, 20, 20, 20],
      [402, 801, 408, 21, 20, 20],
      [802, 802, 808, 21, 20, 20],
    ]
  );
});
