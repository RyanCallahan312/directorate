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

const classes = {
  branch: ["code"],
  discard: ["code", "duration", "test", "control"],
  duration: ["duration"],
  mode: ["code"],
  property: ["test"],
  protocol: ["protocol"],
  regression: ["test", "control"],
  value: ["code"],
} satisfies Record<string, Witness["kind"][]>;

type Destination = keyof typeof classes;

export type BaselineRow = CommentBlock & { id: string };

export type Proof = Pick<Witness, "name" | "digest">;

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
      Object.keys(entry.proof).toSorted().join(",") !== "digest,name" ||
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

export const accepts = (destination: Destination, witness: Witness) => {
  // Duration declarations also count as code when they prove a reviewed discard.
  const kinds: readonly Witness["kind"][] = classes[destination];

  return kinds.includes(witness.kind);
};

export const isDestination = (
  destination: string
): destination is Destination => Boolean(classOf(destination));

export const witnessesIn = (file: File): LocatedWitness[] => {
  const { path, text } = file;
  let found: Witness[] = [];

  if (
    path === architecture ||
    (path.startsWith(`${docStaging}/`) && path.endsWith(".md"))
  ) {
    found = protocolWitnesses(text);
  } else if (tsFile.test(path) && path.startsWith(`${sourceRoot}/`)) {
    found = codeWitnesses(path, text, false);
  } else if (tsFile.test(path) && path.startsWith(`${testRoot}/`)) {
    const relative = path.slice(testRoot.length + 1);

    if (/^[^/]+\.test\.ts$/u.test(relative)) {
      found = codeWitnesses(path, text, true).filter(
        (witness) => witness.kind === "test"
      );
    } else if (relative.startsWith("controls/")) {
      found = codeWitnesses(path, text, true).filter(
        (witness) => witness.kind === "control"
      );
    }
  }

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

      const at = (currentByProof.get(key) ?? []).filter((witness) =>
        accepts(row.destination, witness)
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

  // When only some identical copies can disappear, match retained copies by code context,
  // not file or line. If their context is shared with a removed copy, ask for a separate move.
  const byAnchor = Map.groupBy(current, (block) => block.anchor);
  const originalByAnchor = Map.groupBy(original, (row) => row.anchor);

  const missing = unresolved.filter((row) => {
    const candidates = byAnchor.get(row.anchor) ?? [];
    const originals = originalByAnchor.get(row.anchor) ?? [];

    return candidates.length < originals.length;
  });

  for (const row of missing) {
    errors.push(
      `${row.id} ${location(row)}: unresolved comment missing or ambiguous among identical copies`
    );
  }

  if (original.length > kept.length) {
    const allowed = Map.groupBy(kept, (row) => row.anchor);

    for (const [anchor, copies] of byAnchor) {
      if (copies.length > (allowed.get(anchor)?.length ?? 0)) {
        for (const copy of copies) {
          errors.push(
            `${location(copy)}: resolved comment remains or retained duplicate changed its anchor`
          );
        }
      }
    }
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
