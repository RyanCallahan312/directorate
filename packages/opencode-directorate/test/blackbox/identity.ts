import { isNumber, isObject, isString } from "effect/Predicate";

import type { FreshId, RawTrace, TraceValue } from "./trace.ts";

const rootNames = ["STATE", "REPO", "HOME"] as const;
const sealParts = /^(?<prefix>directorate-\d{14}-)[a-f\d]{6}$/u;

type Token = readonly [kind: FreshId["kind"] | "root", origin: string];

interface Identity {
  readonly origins: ReadonlySet<string>;
  readonly text: (value: string) => string;
  readonly value: (value: TraceValue, kind: string) => TraceValue;
}

interface Span {
  readonly start: number;
  readonly end: number;
  readonly token: Token;
}

// Scan selected top-level fields without reserializing their containing wire record.
const jsonTokens = /"(?:\\.|[^"\\])*"|[{}[\]:,]|[^\s{}[\]:,"]+/gu;

const fields = (raw: string, names: ReadonlySet<string>) => {
  const tokens = [...raw.matchAll(jsonTokens)];
  const found = [];
  let depth = 0;

  for (const [index, match] of tokens.entries()) {
    const [word] = match;

    if (word === "{" || word === "[") {
      depth += 1;
    } else if (word === "}" || word === "]") {
      depth -= 1;
    } else if (
      depth === 1 &&
      names.has(word) &&
      tokens[index + 1]?.[0] === ":"
    ) {
      const value = tokens[index + 2];

      if (value) {
        found.push({ field: word, start: value.index, word: value[0] });
      }
    }
  }

  return found;
};

const leaseFields = new Set(['"pid"']);
const sealFields = new Set(['"host"', '"pid"', '"repo"']);
const sealReferences = new Set(['"id"', '"recheckOf"']);
const journalFields = new Set(['"seal"']);
const bindingFields = new Set(['"location"']);
const bindingReferences = new Set(['"priorSeal"', '"proposed"']);
const manifestReferences = new Set(['"seal"']);

// Binding.save writes a scoped `.intent-` file before renaming over the session record.
const bindingPath =
  /^\.bindings\/(?:ses[\w-]+\.json|\.intent-[\da-z]{6,}\/000000000000)$/u;

const sealRecordPath =
  /\/directorate-\d{14}-[\da-f]{6}\/(?:seal|commit)\.json$/u;

// host-record.ts: hostLocationKey is JSON.stringify([directory, workspaceID ?? ""]).
const locationTuple = /^\["(?:\\.|[^"\\])*","(?:\\.|[^"\\])*"\]$/u;

const stringContent = (word: string): string | undefined => {
  if (!word.startsWith('"')) {
    return undefined;
  }

  try {
    const decoded: TraceValue = JSON.parse(word);

    // Only the serializer's actual escaping is eligible. Changed escaping remains observable.
    return isString(decoded) && JSON.stringify(decoded) === word
      ? decoded
      : undefined;
  } catch {
    return undefined;
  }
};

const embeddedSpans = (
  raw: string,
  names: ReadonlySet<string>,
  spansOf: (nested: string) => readonly Span[]
) =>
  fields(raw, names).flatMap(({ start, word }) => {
    const nested = stringContent(word);

    if (nested === undefined) {
      return [];
    }

    const escapedOffset = (offset: number) =>
      start + JSON.stringify(nested.slice(0, offset)).length - 1;

    return spansOf(nested).map((span) => ({
      end: escapedOffset(span.end),
      start: escapedOffset(span.start),
      token: span.token,
    }));
  });

const fileOf = (
  raw: TraceValue,
  kind: string,
  location: string,
  file?: string
) => {
  if (
    (["fs.read", "fs.write", "host.seed"].includes(kind) && location === "") ||
    (kind === "barrier" && location === "/files/*")
  ) {
    return isObject(raw) && "file" in raw && isString(raw.file)
      ? raw.file
      : undefined;
  }

  return file;
};

const shipPid = (kind: string, location: string, key?: string) =>
  (kind.startsWith("storage.") &&
    key?.startsWith("ship:") &&
    ["/value/pid", "/previous/pid", "/entries/*/value/pid"].includes(
      location
    )) ||
  (kind === "barrier" && /^\/storage\/ship:[^/]+\/pid$/u.test(location)) ||
  (kind === "inbox.attempt" && location === "/visibleShip/pid");

const alternatives = (values: Iterable<string>) =>
  [...values]
    .toSorted((a, b) => b.length - a.length)
    .map((raw) => RegExp.escape(raw))
    .join("|");

const publishedArchives = (
  trace: RawTrace,
  ids: ReadonlyMap<string, Token>
) => {
  const archives = new Map<string, string>();
  const state = trace.roots.STATE;

  if (!state) {
    return archives;
  }

  const directory = `${state}/exports/`;

  for (const { kind, data } of trace.events) {
    if (
      kind === "fs.write" &&
      isObject(data) &&
      "action" in data &&
      data.action === "link" &&
      "file" in data &&
      isString(data.file) &&
      data.file.startsWith(directory)
    ) {
      const name = data.file.slice(directory.length);

      const seal = /^(?<id>directorate-\d{14}-[\da-f]{6})-[^/]+\.zip$/u.exec(
        name
      )?.groups?.id;

      if (seal && ids.get(seal)?.[0] === "seal") {
        archives.set(data.file, seal);
      }
    }
  }

  return archives;
};

export const identity = (
  trace: RawTrace
): Identity | { readonly error: string } => {
  const origins = new Set<string>();
  const seen = new Set<string | number>();
  const texts = new Map<string, Token>();
  const roots = new Map<string, Token>();
  const pids = new Map<number, Token>();

  // server.lease (records/lease.ts) supplies PID and lease token; Mailroom supplies the
  // activation epoch and request IDs. Review lifecycle supplies only the seal suffix.
  // Ship submission and Review recovery wake use SDK SessionMessage.ID.create().
  for (const { kind, origin, value } of trace.freshIds) {
    const token: Token = [kind, origin];
    const logical = JSON.stringify(token);

    if (!origin || origins.has(logical) || seen.has(value)) {
      return {
        error: `duplicate or empty fresh identity origin: ${logical} (${value})`,
      };
    }

    origins.add(logical);
    seen.add(value);

    if (kind === "pid") {
      if (!isNumber(value) || !Number.isSafeInteger(value) || value < 1) {
        return { error: `invalid lease PID: ${value}` };
      }

      pids.set(value, token);
    } else {
      if (
        !isString(value) ||
        !value ||
        (kind === "seal" && !sealParts.test(value))
      ) {
        return { error: `invalid ${kind} identity: ${value}` };
      }

      texts.set(value, token);
    }
  }

  for (const name of rootNames) {
    const value = trace.roots[name];

    if (value !== undefined) {
      if (!value.startsWith("/") || value.endsWith("/") || roots.has(value)) {
        return { error: `invalid ${name} root: ${value}` };
      }

      roots.set(value, ["root", name]);
    }
  }

  const matcher = (includeRoots: boolean) => {
    const patterns = [];

    if (includeRoots && roots.size > 0) {
      patterns.push(
        String.raw`(?<![\w/.-])(?:${alternatives(roots.keys())})(?=/|$|[\s"'(),:;<>\x60\]}])`
      );
    }

    if (texts.size > 0) {
      patterns.push(
        String.raw`(?<![\w-])(?:${alternatives(texts.keys())})(?![\w-])`
      );
    }

    return patterns.length > 0
      ? new RegExp(patterns.join("|"), "gu")
      : undefined;
  };

  const plain = matcher(true);
  const wire = matcher(false);
  const archives = publishedArchives(trace, texts);

  const archivePattern =
    archives.size > 0
      ? new RegExp(
          String.raw`(?<![\w/.-])(?:${alternatives(archives.keys())})(?![\w/-]|\.[\w.])`,
          "gu"
        )
      : undefined;

  const patterns = { literal: undefined, plain, record: wire };

  const sealSpan = (id: string, start: number): Span[] => {
    const token = texts.get(id);
    const prefix = sealParts.exec(id)?.groups?.prefix;

    return token?.[0] === "seal" && prefix
      ? [{ end: start + id.length, start: start + prefix.length, token }]
      : [];
  };

  const archiveSpans = (raw: string) =>
    archivePattern
      ? [...raw.matchAll(archivePattern)].flatMap(({ 0: path, index }) => {
          const seal = archives.get(path);

          return seal ? sealSpan(seal, index + path.lastIndexOf("/") + 1) : [];
        })
      : [];

  const text = (
    raw: string,
    special: readonly Span[] = [],
    mode: "plain" | "record" | "literal" = "plain"
  ) => {
    const parts: (string | Token)[] = [];
    const spans = [...special, ...(mode === "plain" ? archiveSpans(raw) : [])];

    const pattern = patterns[mode];

    let offset = 0;

    if (pattern) {
      for (const match of raw.matchAll(pattern)) {
        const [key] = match;
        const token = roots.get(key) ?? texts.get(key);

        if (token && (mode !== "record" || token[0] !== "seal")) {
          const prefix =
            token[0] === "seal"
              ? (sealParts.exec(key)?.groups?.prefix?.length ?? 0)
              : 0;

          spans.push({
            end: match.index + key.length,
            start: match.index + prefix,
            token,
          });
        }
      }
    }

    for (const { start, end, token } of spans.toSorted(
      (a, b) => a.start - b.start || b.end - a.end
    )) {
      if (start >= offset) {
        parts.push(raw.slice(offset, start), token);
        offset = end;
      }
    }

    parts.push(raw.slice(offset));

    // Encode literal text too, so input cannot impersonate a normalization token.
    return JSON.stringify(parts);
  };

  const encodedRoots = [...roots.entries()]
    .toSorted(([a], [b]) => b.length - a.length)
    .map(
      ([root, token]) => [JSON.stringify(root).slice(1, -1), token] as const
    );

  const recordSpans = (raw: string, names: ReadonlySet<string>) =>
    fields(raw, names).flatMap(({ field, start, word }): Span[] => {
      if (field === '"pid"') {
        const pid = Number(word);
        const token = pids.get(pid);

        return token && String(pid) === word
          ? [{ end: start + word.length, start, token }]
          : [];
      }

      const root = encodedRoots.find(
        ([path]) => word === `"${path}"` || word.startsWith(`"${path}/`)
      );

      return root
        ? [
            {
              end: start + 1 + root[0].length,
              start: start + 1,
              token: root[1],
            },
          ]
        : [];
    });

  const referenceSpans = (raw: string, names: ReadonlySet<string>) =>
    fields(raw, names).flatMap(({ start, word }) =>
      word.startsWith('"') ? sealSpan(word.slice(1, -1), start + 1) : []
    );

  const sealWireSpans = (raw: string) => [
    ...recordSpans(raw, sealFields),
    ...referenceSpans(raw, sealReferences),
  ];

  const bindingSpans = (location: string): readonly Span[] => {
    const repo = encodedRoots.find(([, token]) => token[1] === "REPO");

    if (!repo || !locationTuple.test(location)) {
      return [];
    }

    const [path, token] = repo;
    const first = `["${path}`;

    return location.startsWith(`${first}"`) || location.startsWith(`${first}/`)
      ? [{ end: first.length, start: 2, token }]
      : [];
  };

  const fileText = (raw: string, file: string) => {
    const state = trace.roots.STATE;

    if (
      state &&
      file.startsWith(`${state}/`) &&
      bindingPath.test(file.slice(state.length + 1))
    ) {
      return text(
        raw,
        [
          ...embeddedSpans(raw, bindingFields, bindingSpans),
          ...referenceSpans(raw, bindingReferences),
        ],
        "literal"
      );
    }

    if (
      [trace.roots.STATE, trace.roots.HOME].some(
        (root) => root && file.startsWith(`${root}/`)
      )
    ) {
      if (file.endsWith("/server.lease")) {
        return text(raw, recordSpans(raw, leaseFields), "record");
      }

      const sealSpans = sealRecordPath.test(file)
        ? sealWireSpans
        : (record: string) => recordSpans(record, sealFields);

      if (file.endsWith("/seal.json")) {
        return text(raw, sealSpans(raw), "record");
      }

      if (file.endsWith("/commit.json")) {
        return text(
          raw,
          embeddedSpans(raw, journalFields, sealSpans),
          "record"
        );
      }
    }

    return text(raw);
  };

  const archiveEntry = (raw: TraceValue, file: string) => {
    const state = trace.roots.STATE;

    if (
      !state ||
      !file.startsWith(`${state}/exports/`) ||
      !file.endsWith(".zip") ||
      !isObject(raw) ||
      !("path" in raw) ||
      (raw.path !== "seal/seal.json" && raw.path !== "manifest.json") ||
      !("type" in raw) ||
      raw.type !== "File" ||
      !("text" in raw) ||
      !isString(raw.text)
    ) {
      return raw;
    }

    return {
      ...raw,
      text: text(
        raw.text,
        raw.path === "seal/seal.json"
          ? sealWireSpans(raw.text)
          : referenceSpans(raw.text, manifestReferences),
        "literal"
      ),
    };
  };

  const value = (
    raw: TraceValue,
    kind: string,
    location = "",
    file?: string,
    storageKey?: string
  ): TraceValue => {
    if (file && ["/value/archive/*", "/files/*/archive/*"].includes(location)) {
      return archiveEntry(raw, file);
    }

    if (isString(raw)) {
      return file &&
        ["/text", "/value/text", "/files/*/text"].includes(location)
        ? fileText(raw, file)
        : text(raw);
    }

    if (isNumber(raw) && shipPid(kind, location, storageKey)) {
      const token = pids.get(raw);

      if (token) {
        return JSON.stringify(token);
      }
    }

    if (Array.isArray(raw)) {
      return raw.map((item: TraceValue) =>
        value(item, kind, `${location}/*`, file, storageKey)
      );
    }

    if (isObject(raw)) {
      const currentFile = fileOf(raw, kind, location, file);
      const key = "key" in raw && isString(raw.key) ? raw.key : storageKey;

      return Object.fromEntries(
        Object.entries(raw).map(([field, item]) => [
          text(field),
          value(item, kind, `${location}/${field}`, currentFile, key),
        ])
      );
    }

    return raw;
  };

  return { origins, text, value };
};
