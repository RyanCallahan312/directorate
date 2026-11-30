import { createHash } from "node:crypto";
import { createRequire } from "node:module";

interface Position {
  line: number;
  column: number;
}

interface Span {
  start: number;
  end: number;
  loc: { start: Position; end: Position };
}

type Comment = Span & { type: "CommentLine" | "CommentBlock"; value: string };

type Token = Span & { type: { label: string } | Comment["type"] };

type Node = Span & {
  type: string;
  name?: string;
  value?: Node | string;
  id?: Node;
  key?: Node;
  computed?: boolean;
  init?: Node;
  callee?: Node;
  object?: Node;
  property?: Node;
  properties?: (Node & { value?: Node })[];
  arguments?: Node[];
  typeAnnotation?: Node;
  declarations?: Node[];
};

interface Parsed {
  program: Node;
  comments: Comment[];
  tokens: Token[];
}

// shortcut: use Ultracite's locked Babel parser, declare it directly if this tool outlives the refactor.
const ultracite = createRequire(import.meta.resolve("ultracite/oxfmt"));
const magicast = createRequire(ultracite.resolve("magicast"));

const parser: {
  parse: (
    source: string,
    options: {
      sourceType: string;
      plugins: string[];
      tokens: boolean;
      attachComment: boolean;
    }
  ) => Parsed;
} = magicast("@babel/parser");

const {
  VISITOR_KEYS,
}: { VISITOR_KEYS: Record<string, readonly (keyof Node)[]> } =
  magicast("@babel/types");

export interface CommentBlock {
  path: string;
  line: number;
  endLine: number;
  column: number;
  text: string;
  anchor: string;
  auto: "banner" | "restatement" | null;
}

export interface Witness {
  name: string;
  kind: "code" | "control" | "duration" | "test" | "protocol";
  line: number;
  digest: string;
}

export const digest = (text: string) =>
  createHash("sha256").update(text).digest("hex");

const nodes = function* nodes(root: Node): Generator<Node> {
  yield root;

  for (const key of VISITOR_KEYS[root.type] ?? []) {
    const children = root[key];

    // SAFETY: Babel visitor keys only point at AST nodes or arrays of nullable AST nodes.
    for (const child of [children].flat() as (Node | null | undefined)[]) {
      if (child) {
        yield* nodes(child);
      }
    }
  }
};

const parse = (path: string, source: string) =>
  parser.parse(source, {
    attachComment: false,
    plugins: path.endsWith(".tsx") ? ["typescript", "jsx"] : ["typescript"],
    sourceType: "unambiguous",
    tokens: true,
  });

export const commentRanges = (
  path: string,
  source: string
): { start: number; end: number }[] =>
  parse(path, source).comments.map(({ start, end }) => ({ end, start }));

const codeTokens = (tokens: Token[]) =>
  tokens.filter(
    (token) =>
      token.end > token.start &&
      token.type !== "CommentLine" &&
      token.type !== "CommentBlock"
  );

const restatements = (declarations: Iterable<Node>, source: string) => {
  const names = new Map<number, string>();

  for (const node of declarations) {
    if (
      node.type !== "VariableDeclaration" ||
      node.declarations?.length !== 1
    ) {
      continue;
    }

    const id = node.declarations[0]?.id;
    const annotation = id?.typeAnnotation?.typeAnnotation;

    if (
      id?.type === "Identifier" &&
      annotation &&
      /^(?:TSString|TSNumber|TSBoolean|TSBigInt|TSSymbol|TSUnknown)Keyword$/u.test(
        annotation.type
      )
    ) {
      const lineStart = source.lastIndexOf("\n", node.start - 1) + 1;

      if (/^\s*(?:export\s+)?$/u.test(source.slice(lineStart, node.start))) {
        names.set(
          node.loc.start.line,
          `${id.name}: ${source.slice(annotation.start, annotation.end)}`
        );
      }
    }
  }

  return names;
};

const banner = (body: string) =>
  // Framing alone does not make an explanatory heading safe to clear.
  /^(?:-{5,}|={5,})$/u.test(body) ||
  /^-{5,} (?:the )?(?:admission|activation machine|change bulletin|desk|door|effects|helpers|hooks|host events|jobs|machine|observer|policy|Pump machine|recovery|render|revisions|steps|tool input values|writers) -{5,}$/iu.test(
    body
  );

const groupComments = (comments: Comment[], source: string) => {
  const groups: Comment[][] = [];

  for (const comment of comments) {
    const group = groups.at(-1);
    const previous = group?.at(-1);
    const lineStart = source.lastIndexOf("\n", (previous?.start ?? 0) - 1) + 1;

    if (
      group &&
      previous?.type === "CommentLine" &&
      comment.type === "CommentLine" &&
      previous.loc.end.line + 1 === comment.loc.start.line &&
      source.slice(lineStart, previous.start).trim() === "" &&
      /^\s*$/u.test(source.slice(previous.end, comment.start))
    ) {
      group.push(comment);
    } else {
      groups.push([comment]);
    }
  }

  return groups;
};

export const extractComments = (
  path: string,
  source: string
): CommentBlock[] => {
  const { comments, program, tokens } = parse(path, source);
  const declarations = restatements(nodes(program), source);
  const code = codeTokens(tokens);
  const blocks: CommentBlock[] = [];
  let cursor = 0;

  for (const [first, ...rest] of groupComments(comments, source)) {
    if (!first) {
      continue;
    }

    const last = rest.at(-1) ?? first;

    while ((code[cursor]?.end ?? Number.POSITIVE_INFINITY) <= first.start) {
      cursor += 1;
    }

    const after = code.slice(cursor, cursor + 20);

    const nearby =
      after.length > 0 ? after : code.slice(Math.max(0, cursor - 6), cursor);

    const body = first.value.trim().replace(/^\*\s*/u, "");
    const nextLine = last.loc.end.line + 1;

    const standalone =
      source
        .slice(source.lastIndexOf("\n", first.start - 1) + 1, first.start)
        .trim() === "";

    const label = declarations.get(nextLine);
    let auto: CommentBlock["auto"] = null;

    if (standalone && rest.length === 0) {
      if (banner(body)) {
        auto = "banner";
      } else if (label && (label === body || `${label}.` === body)) {
        auto = "restatement";
      }
    }

    blocks.push({
      anchor: nearby
        .map((token) => source.slice(token.start, token.end))
        .join(" "),
      auto,
      column: first.loc.start.column + 1,
      endLine: last.loc.end.line,
      line: first.loc.start.line,
      path,
      text: [first, ...rest]
        .map((comment) =>
          source.slice(comment.start, comment.end).replaceAll("\r\n", "\n")
        )
        .join("\n"),
    });
  }

  return blocks;
};

const named = (node: Node | undefined) => {
  if (node?.type === "Identifier") {
    return node.name;
  }

  return node?.type === "StringLiteral" ? String(node.value) : undefined;
};

const codeName = (node: Node) => {
  if (
    [
      "VariableDeclarator",
      "FunctionDeclaration",
      "ClassDeclaration",
      "TSInterfaceDeclaration",
      "TSTypeAliasDeclaration",
      "TSEnumDeclaration",
    ].includes(node.type)
  ) {
    return named(node.id);
  }

  if (
    !node.computed &&
    [
      "ObjectMethod",
      "ObjectProperty",
      "ClassMethod",
      "ClassProperty",
      "TSPropertySignature",
      "TSMethodSignature",
    ].includes(node.type)
  ) {
    return named(node.key);
  }
};

const member = (node: Node | undefined, owner: string) => {
  if (
    node?.type === "MemberExpression" &&
    !node.computed &&
    node.object?.name === owner
  ) {
    return node.property?.name;
  }
};

const testName = (node: Node) => {
  if (node.type !== "CallExpression") {
    return;
  }

  const { callee } = node;
  const [title, body] = node.arguments ?? [];

  if (
    title?.type === "StringLiteral" &&
    body &&
    ((callee?.type === "Identifier" &&
      ["it", "test"].includes(callee.name ?? "")) ||
      ["effect", "scoped", "prop"].includes(member(callee, "it") ?? "") ||
      ["effect", "scoped", "prop"].includes(member(callee, "test") ?? ""))
  ) {
    return named(title);
  }
};

const controlName = (node: Node) => {
  const [config] = node.arguments ?? [];

  if (
    node.type === "CallExpression" &&
    node.callee?.type === "Identifier" &&
    node.callee.name === "control" &&
    config?.type === "ObjectExpression"
  ) {
    const id = config.properties?.find(
      (property) => !property.computed && named(property.key) === "id"
    );

    if (id?.value?.type === "StringLiteral") {
      return named(id.value);
    }
  }
};

const witnessDigest = (
  source: string,
  node: Span,
  tokens: Token[],
  starts: ReadonlyMap<number, number>
) => {
  const parts: string[] = [];

  for (
    let i = starts.get(node.start) ?? tokens.length;
    i < tokens.length;
    i += 1
  ) {
    const token = tokens[i];

    if (!token || token.end > node.end) {
      break;
    }

    parts.push(source.slice(token.start, token.end));
  }

  if (parts.length === 0) {
    throw new Error("witness does not start at a code token");
  }

  return digest(JSON.stringify(parts));
};

export const codeWitnesses = (
  path: string,
  source: string,
  tests: boolean
): Witness[] => {
  const witnesses: Witness[] = [];
  const parsed = parse(path, source);
  const tokens = codeTokens(parsed.tokens);
  const starts = new Map(tokens.map((token, index) => [token.start, index]));

  for (const node of nodes(parsed.program)) {
    const test = tests ? testName(node) : undefined;
    const control = tests ? controlName(node) : undefined;
    const name = tests ? (test ?? control) : codeName(node);

    if (name) {
      const duration =
        node.init?.type === "CallExpression" &&
        member(node.init.callee, "Duration");

      let kind: Witness["kind"] = duration ? "duration" : "code";

      if (test) {
        kind = "test";
      } else if (control) {
        kind = "control";
      }

      witnesses.push({
        digest: witnessDigest(source, node, tokens, starts),
        kind,
        line: node.loc.start.line,
        name,
      });
    }
  }

  return witnesses;
};

export const protocolWitnesses = (source: string): Witness[] => {
  const sections: { name: string; line: number; lines: string[] }[] = [];
  let fence: string | undefined;

  for (const [index, line] of source.split(/\r?\n/u).entries()) {
    const marker = /^ {0,3}(?<fence>`{3,}|~{3,})/u.exec(line)?.groups?.fence;

    if (marker && (!fence || marker.startsWith(fence))) {
      fence = fence ? undefined : marker;
    } else if (!fence) {
      const title = /^ {0,3}#{1,6}\s+(?<title>.+?)\s*#*\s*$/u.exec(line)?.groups
        ?.title;

      if (title) {
        sections.push({ line: index + 1, lines: [], name: title });
      }
    }

    sections.at(-1)?.lines.push(line);
  }

  return sections
    .values()
    .filter(({ lines }) => lines.slice(1).join("\n").trim() !== "")
    .map<Witness>(({ name, line, lines }) => ({
      digest: digest(lines.join("\n").trimEnd()),
      kind: "protocol",
      line,
      name,
    }))
    .toArray();
};
