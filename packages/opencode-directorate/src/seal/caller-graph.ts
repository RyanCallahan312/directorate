const CODE_FILE = /\.(?:[cm]?[jt]sx?)$/u;

const STATIC_IMPORT =
  /\b(?:import|export)\s+(?:type\s+)?(?:[^'";]*?\bfrom\s*)?["'](?<specifier>[^"'\n]+)["']/gu;

const CALLED_IMPORT =
  /\b(?:import|require)\s*\(\s*["'](?<specifier>[^"'\n]+)["']\s*\)/gu;

const EXPORT_LINE = /^\s*export\b/u;

const FUNCTION_DECLARATION =
  /^export\s+(?:default\s+)?(?:declare\s+)?(?:async\s+)?function\b/u;

const BINDING = /^export\s+(?:declare\s+)?(?:const|let|var)\s/u;

const RESOLVED_EXTENSIONS = [
  "",
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  "/index.ts",
  "/index.tsx",
  "/index.js",
  "/index.mjs",
];

const SOURCE_FOR_EMITTED = [
  [/\.js$/u, [".ts", ".tsx"]],
  [/\.jsx$/u, [".tsx"]],
  [/\.mjs$/u, [".mts"]],
  [/\.cjs$/u, [".cts"]],
] as const;

const STATEMENT_MAX_LINES = 40;

const OPENERS = "([{";
const CLOSERS = ")]}";

export const isCodeFile = (path: string) => CODE_FILE.test(path);

/** Module specifiers a file imports or re-exports, in source order and without duplicates. */
export const importSpecifiers = (text: string) => [
  ...new Set(
    [...text.matchAll(STATIC_IMPORT), ...text.matchAll(CALLED_IMPORT)]
      .toSorted((a, b) => (a.index ?? 0) - (b.index ?? 0))
      .flatMap((m) => m.groups?.["specifier"] ?? [])
  ),
];

/** The repository path the segments name, or none when they climb above the repository root. */
const normalized = (segments: readonly string[]) => {
  const out: string[] = [];

  for (const segment of segments) {
    if (segment === "..") {
      if (out.pop() === undefined) {
        return;
      }
    } else if (segment !== "." && segment !== "") {
      out.push(segment);
    }
  }

  return out.join("/");
};

/** The sealed file a relative specifier imported from `from` names, if any; package and alias imports resolve to none. */
export const resolveImport = (
  from: string,
  specifier: string,
  known: ReadonlySet<string>
) => {
  if (!specifier.startsWith("./") && !specifier.startsWith("../")) {
    return;
  }

  const base = normalized([
    ...from.split("/").slice(0, -1),
    ...specifier.split("/"),
  ]);

  if (base === undefined) {
    return;
  }

  const emitted = SOURCE_FOR_EMITTED.flatMap(([pattern, sources]) =>
    pattern.test(base) ? sources.map((ext) => base.replace(pattern, ext)) : []
  );

  return [
    ...RESOLVED_EXTENSIONS.map((ext) => `${base}${ext}`),
    ...emitted,
  ].find((candidate) => known.has(candidate));
};

const depthStep = (char: string) => {
  if (OPENERS.includes(char)) {
    return 1;
  }

  return CLOSERS.includes(char) ? -1 : 0;
};

const CONTINUATION = /\n\s*[.?:|&=,)\]}>]/uy;
const ASSIGNMENT = /[=](?![=>])/uy;

const matchesAt = (pattern: RegExp, text: string, at: number) => {
  pattern.lastIndex = at;

  return pattern.test(text);
};

/** The text before the first top-level position where `stop` holds, or all of it when none does. */
const upTo = (
  text: string,
  stop: (text: string, at: number, depth: number) => boolean
) => {
  let depth = 0;

  for (let at = 0; at < text.length; at += 1) {
    if (stop(text, at, depth)) {
      return text.slice(0, at);
    }

    depth += depthStep(text.charAt(at));
  }

  return text;
};

/** The statement starting at `start`, and whether it ended within the line limit or at the end of the file. */
const statementAt = (lines: readonly string[], start: number) => {
  const window = lines.slice(start, start + STATEMENT_MAX_LINES).join("\n");

  const statement = upTo(
    window,
    (text, at, depth) =>
      depth <= 0 &&
      (text.startsWith(";", at) ||
        (text.startsWith("\n", at) && !matchesAt(CONTINUATION, text, at)))
  );

  return {
    complete:
      statement !== window || start + STATEMENT_MAX_LINES >= lines.length,
    text: statement,
  };
};

const BODY_FOLLOWS = /[\w$)\]}>]$/u;
const TYPE_KEYWORD = /\b(?:as|extends|infer|is|keyof|satisfies)$/u;

/** Whether a top-level brace after `head` opens a body rather than an object type. */
const opensBody = (head: string) => {
  const before = head.trimEnd();

  return BODY_FOLLOWS.test(before) && !TYPE_KEYWORD.test(before);
};

/**
 * A function declaration's head: the statement before the top-level brace that opens its body. A brace after `:`,
 * `|`, `&`, `<` or a type keyword opens an object type, so a head with no body brace is kept whole.
 */
const functionHead = (statement: string) =>
  upTo(
    statement,
    (text, at, depth) =>
      depth === 0 && text.startsWith("{", at) && opensBody(text.slice(0, at))
  );

const bindingHead = (statement: string) => {
  const binding = upTo(
    statement,
    (text, at, depth) => depth === 0 && matchesAt(ASSIGNMENT, text, at)
  );

  if (binding === statement) {
    return statement;
  }

  const value = statement.slice(binding.length + 1);

  const parameters = upTo(
    value,
    (text, at, depth) => depth === 0 && text.startsWith("=>", at)
  );

  return parameters === value ? statement : `${binding}=${parameters}=>`;
};

const signatureOf = (statement: string) => {
  const flat = statement.replaceAll(/\s+/gu, " ").trim();

  if (FUNCTION_DECLARATION.test(flat)) {
    return functionHead(flat).trim();
  }

  return (BINDING.test(flat) ? bindingHead(flat) : flat).trim();
};

/**
 * Each export's public shape: a function's head without its body, an arrow binding's parameters and return type, and
 * any other exported statement whole (classes, interfaces, types, values, and re-exports). An edit inside a function
 * body leaves these unchanged.
 */
export const exportSignatures = (text: string) => {
  const lines = text.split("\n");

  const statements = lines.flatMap((line, i) =>
    EXPORT_LINE.test(line) ? [statementAt(lines, i)] : []
  );

  // Why: a statement cut off at the line limit can hide a changed member, so the whole file stands in for its exports.
  return statements.every((s) => s.complete)
    ? statements.map((s) => signatureOf(s.text)).toSorted()
    : [text];
};
