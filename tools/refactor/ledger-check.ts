import {
  codeWitnesses,
  digest,
  extractComments,
  protocolWitnesses,
} from "./ledger-source.ts";
import type { CommentBlock, Witness } from "./ledger-source.ts";

export const sourceRoot = "packages/opencode-directorate/src";
export const testRoot = "packages/opencode-directorate/test";
export const architecture = "packages/opencode-directorate/ARCHITECTURE.md";
export const docStaging = "refactor/docs";
export const tsFile = /\.(?:[cm]?ts|tsx)$/u;
export const toolingTests = ["tools/refactor", "tools/oxlint/directorate"];

const classes = {
  branch: ["code", "duration"],
  discard: ["code", "duration", "test", "control"],
  duration: ["duration"],
  mode: ["code", "duration"],
  property: ["test"],
  protocol: ["protocol"],
  regression: ["test", "control"],
  value: ["code", "duration"],
} satisfies Record<string, Witness["kind"][]>;

type Destination = keyof typeof classes;

export type BaselineRow = CommentBlock & { id: string };

export type Proof = Pick<Witness, "name" | "digest"> & { path?: string };

export interface Resolution {
  id: string;
  destination: Destination;
  reason: string;
  proof: Proof;
}

export interface File {
  path: string;
  text: string;
}

export type LocatedWitness = Witness & { path: string };

export const location = ({ path, line }: { path: string; line: number }) =>
  `${path}:${line}`;

const classOf = (destination: string) =>
  Object.keys(classes).find((key) => key === destination);

const validatesPath = (path: string | undefined) =>
  path &&
  String(path) === path &&
  !path.includes("\\") &&
  !path.includes("\0") &&
  path.split("/").every((part) => part !== "" && part !== "." && part !== "..");

export const decodeResolutions = (text: string, path: string) => {
  const entries: Resolution[] = JSON.parse(text);

  if (!Array.isArray(entries)) {
    throw new TypeError(`${path}: expected an array of resolutions`);
  }

  for (const [index, entry] of entries.entries()) {
    if (
      !entry ||
      Object.keys(entry).toSorted().join(",") !==
        "destination,id,proof,reason" ||
      String(entry.id) !== entry.id ||
      !classOf(entry.destination) ||
      String(entry.reason) !== entry.reason ||
      entry.reason.trim() === "" ||
      !entry.proof ||
      !["digest,name", "digest,name,path"].includes(
        Object.keys(entry.proof).toSorted().join(",")
      ) ||
      ("path" in entry.proof && !validatesPath(entry.proof.path)) ||
      String(entry.proof.name) !== entry.proof.name ||
      entry.proof.name.trim() === "" ||
      String(entry.proof.digest) !== entry.proof.digest ||
      !/^[a-f0-9]{64}$/u.test(entry.proof.digest)
    ) {
      throw new TypeError(`${path}: invalid resolution at index ${index}`);
    }
  }

  return entries;
};

export const baselineRows = (comments: CommentBlock[]): BaselineRow[] =>
  comments.map((comment) => ({
    id: `A1-${digest(JSON.stringify([comment.path, comment.line, comment.column, comment.text])).slice(0, 16)}`,
    ...comment,
  }));

export const matchesInventory = (
  text: string,
  baseline: string,
  rows: BaselineRow[]
) => JSON.stringify(JSON.parse(text)) === JSON.stringify({ baseline, rows });

export const commentsIn = (files: File[]) =>
  files.flatMap(({ path, text }) => extractComments(path, text));

export const accepts = (
  destination: Destination,
  witness: Pick<Witness, "kind">
) => {
  const kinds: readonly Witness["kind"][] = classes[destination];

  return kinds.includes(witness.kind);
};

export const isDestination = (
  destination: string
): destination is Destination => Boolean(classOf(destination));

export const witnessMode = (path: string) => {
  if (
    path === architecture ||
    (path.startsWith(`${docStaging}/`) && path.endsWith(".md"))
  ) {
    return "protocol";
  }

  if (tsFile.test(path) && path.startsWith(`${sourceRoot}/`)) {
    return "code";
  }

  if (path.startsWith(`${testRoot}/`)) {
    const relative = path.slice(testRoot.length + 1);

    // CI covers the root, ci/, and controls/; use the documented test:file runner for blackbox/.
    if (
      /^(?:(?:ci|controls)\/|blackbox\/(?:[^/]+\/)*)?[^/]+\.test\.ts$/u.test(
        relative
      )
    ) {
      return "test";
    }

    if (
      tsFile.test(path) &&
      relative.startsWith("controls/") &&
      !relative.endsWith(".test.ts")
    ) {
      return "control";
    }
  }

  if (
    /^tools\/(?:refactor\/[^/]+|oxlint\/directorate\/.+)\.test\.ts$/u.test(path)
  ) {
    return "test";
  }
};

export const acceptsPath = (destination: Destination, path: string) => {
  const mode = witnessMode(path);

  return mode
    ? accepts(destination, { kind: mode }) ||
        (mode === "code" && accepts(destination, { kind: "duration" }))
    : false;
};

export const witnessesIn = (
  file: File,
  names?: ReadonlySet<string>
): LocatedWitness[] => {
  const { path, text } = file;
  const mode = witnessMode(path);

  if (!mode) {
    return [];
  }

  const found =
    mode === "protocol"
      ? protocolWitnesses(text)
      : codeWitnesses(path, text, mode, names);

  return found.map((witness) => ({ ...witness, path }));
};

const keyOf = ({ name, digest: hash }: Proof) => `${hash}:${name}`;

const commentKey = ({ text, column }: CommentBlock) => {
  if (!text.startsWith("/*") || column === 1) {
    return text;
  }

  const [first, ...body] = text.split("\n");

  return [
    first,
    ...body.map((line) => {
      const indentation = /^[ \t]*/u.exec(line)?.[0] ?? "";

      return line.slice(Math.min(column - 1, indentation.length));
    }),
  ].join("\n");
};

export const checkResolutions = (
  baseline: BaselineRow[],
  resolutions: Resolution[],
  current: LocatedWitness[],
  original: LocatedWitness[]
) => {
  const errors: string[] = [];
  const ids = new Map(baseline.map((row) => [row.id, row]));
  const accepted = new Set<string>();
  const seen = new Set<string>();
  const originalByProof = Map.groupBy(original, keyOf);
  const currentByProof = Map.groupBy(current, keyOf);

  for (const row of resolutions) {
    const baselineRow = ids.get(row.id);

    if (seen.has(row.id)) {
      errors.push(`${row.id}: duplicate resolution`);
    } else if (!baselineRow || baselineRow.auto) {
      errors.push(
        `${row.id}: resolution does not name an unresolved baseline row`
      );
    } else {
      const key = keyOf(row.proof);

      const at = (currentByProof.get(key) ?? []).filter(
        (witness) =>
          accepts(row.destination, witness) &&
          (!row.proof.path || witness.path === row.proof.path)
      );

      if (at.length !== 1) {
        errors.push(
          `${row.id}: expected one live ${row.destination} witness for ${JSON.stringify(row.proof.name)}, found ${at.length}`
        );
      } else if (
        row.destination !== "discard" &&
        originalByProof
          .get(key)
          ?.some((witness) => accepts(row.destination, witness))
      ) {
        errors.push(
          `${row.id}: witness is unchanged from sem-base; it does not show a transfer`
        );
      } else {
        accepted.add(row.id);
      }
    }

    seen.add(row.id);
  }

  return { accepted, errors };
};

const identityKey = ({ path, anchor }: CommentBlock) =>
  JSON.stringify([path, anchor]);

const checkCopies = (
  original: BaselineRow[],
  current: CommentBlock[],
  resolved: ReadonlySet<string>
) => {
  const errors: string[] = [];

  const unresolved = original.filter(
    (row) => !row.auto && !resolved.has(row.id)
  );

  const kept = original.filter((row) => !resolved.has(row.id));

  if (current.length > kept.length) {
    return current.map(
      (block) =>
        `${location(block)}: unexpected comment copy ${JSON.stringify(block.text)}`
    );
  }

  if (current.length === kept.length && kept.length === original.length) {
    return errors;
  }

  const matched = new Set<BaselineRow>();

  // Strong matches consume rows before path-only fallback, but a resolved row
  // never stops being a competing identity.
  const pairs = Map.groupBy(original, identityKey);
  const anchors = Map.groupBy(original, (row) => row.anchor);
  const files = Map.groupBy(original, (row) => row.path);
  const ambiguous: CommentBlock[] = [];
  let remaining = current;

  for (const candidatesFor of [
    (block: CommentBlock) => pairs.get(identityKey(block)) ?? null,
    (block: CommentBlock) => anchors.get(block.anchor) ?? null,
    (block: CommentBlock) => files.get(block.path) ?? null,
  ]) {
    const groups = Map.groupBy(remaining, candidatesFor);
    remaining = groups.get(null) ?? [];

    for (const [candidates, copies] of groups) {
      if (!candidates) {
        continue;
      }

      const available = candidates.filter((row) => !matched.has(row));

      if (
        available.some((row) => resolved.has(row.id)) ||
        copies.length > available.length ||
        (copies.length < available.length &&
          available.some((row) => row.auto) &&
          available.some((row) => !row.auto))
      ) {
        ambiguous.push(...copies);
      } else {
        for (const row of available.slice(0, copies.length)) {
          matched.add(row);
        }
      }
    }
  }

  for (const row of unresolved.filter((candidate) => !matched.has(candidate))) {
    errors.push(
      `${row.id} ${location(row)}: unresolved comment missing or ambiguous among identical copies`
    );
  }

  for (const block of [...ambiguous, ...remaining]) {
    errors.push(
      `${location(block)}: resolved comment remains or duplicate identity is ambiguous`
    );
  }

  return errors;
};

export const checkComments = (
  baseline: BaselineRow[],
  current: CommentBlock[],
  resolved: ReadonlySet<string>
) => {
  const original = Map.groupBy(baseline, commentKey);
  const live = Map.groupBy(current, commentKey);
  const errors: string[] = [];

  for (const [text, rows] of original) {
    errors.push(...checkCopies(rows, live.get(text) ?? [], resolved));
    live.delete(text);
  }

  for (const rows of live.values()) {
    for (const block of rows) {
      errors.push(
        `${location(block)}: new comment ${JSON.stringify(block.text)}`
      );
    }
  }

  return errors;
};
