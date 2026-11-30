import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import pathUtil from "node:path";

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
  body?: Node | Node[];
  params?: Node[];
  expression?: Node;
  source?: Node;
  imported?: Node;
  importKind?: string;
  generator?: boolean;
  typeAnnotation?: Node;
  declarations?: Node[];
};

interface Parsed {
  program: Node;
  comments: Comment[];
  tokens: Token[];
}

// shortcut: use Ultracite's locked Babel tools, declare them directly if this tool outlives the refactor.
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

interface NodePath {
  node: Node;
  parentPath: NodePath | null;
  scope: {
    getBinding: (
      name: string
    ) => { constant: boolean; identifier: Node; path: NodePath } | undefined;
  };
}

const traverse: (
  ast: Parsed,
  visitors: Record<string, (path: NodePath) => void>
) => void = magicast("@babel/traverse").default;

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

type Callback = Node & { body: Node };

interface Registration {
  title: string;
  suite: boolean;
  callback: Callback;
}

const isCallback = (node: Node | undefined): node is Callback =>
  node?.type === "ArrowFunctionExpression" ||
  (node?.type === "FunctionExpression" && !node.generator);

const activeOptions = (options: Node) =>
  options.type === "ObjectExpression" &&
  options.properties?.every((property) => {
    const key = named(property.key);

    return (
      !property.computed &&
      key !== undefined &&
      (!["skip", "todo", "only"].includes(key) ||
        (property.value?.type === "BooleanLiteral" && !property.value.value))
    );
  });

const registrationCallback = (node: Node) => {
  const [, second, third, ...rest] = node.arguments ?? [];
  const callback = third ?? second;

  if (
    !second ||
    !isCallback(callback) ||
    rest.length > 0 ||
    (third && !activeOptions(second))
  ) {
    return;
  }

  const statements = callback.body.body;
  const context = callback.params?.[0];

  if (Array.isArray(statements) && statements.length === 0) {
    return;
  }

  if (
    context?.type === "Identifier" &&
    context.name &&
    (Array.isArray(statements) ? statements : [callback.body]).some(
      (statement) => {
        const expression = statement.expression ?? statement;
        const command = member(expression.callee, context.name ?? "");

        return (
          expression.type === "CallExpression" &&
          (command === "skip" || command === "todo")
        );
      }
    )
  ) {
    return;
  }

  return callback;
};

const importedRunner = (
  specifier: NodePath,
  method: string | undefined,
  direct: boolean
) => {
  const imported = specifier.node;
  const declaration = specifier.parentPath?.node;

  if (
    declaration?.type !== "ImportDeclaration" ||
    declaration.source?.value !== "node:test" ||
    declaration.importKind === "type" ||
    imported.importKind === "type"
  ) {
    return;
  }

  if (imported.type === "ImportNamespaceSpecifier") {
    return method;
  }

  if (imported.type === "ImportDefaultSpecifier") {
    return direct ? "test" : method;
  }

  if (imported.type === "ImportSpecifier") {
    const name = named(imported.imported);

    if (direct) {
      return name;
    }

    return name === "test" ? method : undefined;
  }
};

const hasReachableStatement = (block: Node, statement: Node) => {
  const statements = block.body;

  if (!Array.isArray(statements)) {
    return false;
  }

  const index = statements.indexOf(statement);

  return (
    index !== -1 &&
    !statements
      .slice(0, index)
      .some(
        (node) =>
          node.type === "ReturnStatement" || node.type === "ThrowStatement"
      )
  );
};

// Only follow direct registration statements and inline callbacks of runnable registrations.
const registrationContainer = (
  call: NodePath,
  registrations: ReadonlyMap<Node, Registration>
) => {
  let child = call;
  let parent = call.parentPath;
  let joined = false;

  if (parent?.node.type === "AwaitExpression") {
    joined = true;
    child = parent;
    parent = parent.parentPath;
  }

  if (
    parent?.node.type === "ReturnStatement" ||
    parent?.node.type === "ExpressionStatement"
  ) {
    joined ||= parent.node.type === "ReturnStatement";
    child = parent;
    parent = parent.parentPath;
  }

  if (
    parent?.node.type === "Program" ||
    parent?.node.type === "BlockStatement"
  ) {
    if (!hasReachableStatement(parent.node, child.node)) {
      return;
    }

    if (parent.node.type === "Program") {
      return { joined, parent: null };
    }

    child = parent;
    parent = parent.parentPath;
  } else {
    joined = true;
  }

  if (parent?.node.body === child.node && parent.parentPath) {
    const registration = registrations.get(parent.parentPath.node);

    if (registration?.callback === parent.node) {
      return { joined, parent: registration };
    }
  }
};

const resolveRunner = (
  path: NodePath,
  container: NonNullable<ReturnType<typeof registrationContainer>>
) => {
  const { callee } = path.node;
  const owner = callee?.type === "MemberExpression" ? callee.object : callee;
  const binding = owner?.name ? path.scope.getBinding(owner.name) : undefined;

  if (!binding?.constant) {
    return;
  }

  const method = owner?.name ? member(callee, owner.name) : undefined;

  if (!container.parent || container.parent.suite) {
    return importedRunner(binding.path, method, callee?.type === "Identifier");
  }

  if (
    method === "test" &&
    container.joined &&
    container.parent.callback.params?.[0] === binding.identifier
  ) {
    return "test";
  }
};

const testRegistration = (
  path: NodePath,
  registrations: ReadonlyMap<Node, Registration>
): Registration | undefined => {
  const [title] = path.node.arguments ?? [];

  if (title?.type !== "StringLiteral") {
    return;
  }

  const name = named(title);
  const callback = registrationCallback(path.node);
  const container = registrationContainer(path, registrations);

  if (!name || !callback || !container) {
    return;
  }

  const runner = resolveRunner(path, container);

  if (runner && ["test", "it", "describe", "suite"].includes(runner)) {
    return {
      callback,
      suite: runner === "describe" || runner === "suite",
      title: name,
    };
  }
};

type Scope = NodePath["scope"];

interface ValueImport {
  source: string;
  members: string[];
}

const namedValueImport = (
  node: Node,
  scope: Scope
): ValueImport | undefined => {
  const binding = node.name ? scope.getBinding(node.name) : undefined;
  const specifier = binding?.path.node;
  const declaration = binding?.path.parentPath?.node;

  if (
    !binding?.constant ||
    !specifier ||
    declaration?.type !== "ImportDeclaration" ||
    declaration.source?.type !== "StringLiteral" ||
    declaration.importKind === "type" ||
    specifier.importKind === "type"
  ) {
    return;
  }

  const source = String(declaration.source.value);

  if (specifier.type === "ImportNamespaceSpecifier") {
    return { members: [], source };
  }

  if (specifier.type === "ImportSpecifier") {
    const name = named(specifier.imported);

    if (name) {
      return { members: [name], source };
    }
  }
};

const valueImport = (
  node: Node | undefined,
  scope: Scope
): ValueImport | undefined => {
  if (node?.type === "Identifier") {
    return namedValueImport(node, scope);
  }

  if (
    node?.type === "MemberExpression" &&
    !node.computed &&
    node.property?.name
  ) {
    const base = valueImport(node.object, scope);

    if (base) {
      return {
        members: [...base.members, node.property.name],
        source: base.source,
      };
    }
  }
};

const durationExport = (node: Node | undefined, scope: Scope) => {
  const imported = valueImport(node, scope);

  if (imported?.source === "effect/Duration" && imported.members.length === 1) {
    return imported.members[0];
  }

  if (
    imported?.source === "effect" &&
    imported.members.length === 2 &&
    imported.members[0] === "Duration"
  ) {
    return imported.members[1];
  }
};

// shortcut: recognize Duration-returning Effect exports; use type analysis if custom transforms need proofs.
const durationConstants = new Set(["zero", "infinity", "negativeInfinity"]);

const durationConstructors = new Set([
  "nanos",
  "micros",
  "millis",
  "seconds",
  "minutes",
  "hours",
  "days",
  "weeks",
  "fromInputUnsafe",
]);

const unaryDuration = new Set(["abs", "negate"]);

const dualDuration = new Set([
  "min",
  "max",
  "clamp",
  "divideUnsafe",
  "times",
  "subtract",
  "sum",
]);

const isDurationTransform = (node: Node, scope: Scope) => {
  if (node.type === "CallExpression") {
    const name = durationExport(node.callee, scope);
    const [arg] = node.arguments ?? [];

    return (
      name &&
      dualDuration.has(name) &&
      node.arguments?.length === 1 &&
      arg?.type !== "SpreadElement"
    );
  }

  const name = durationExport(node, scope);

  return name && unaryDuration.has(name);
};

const pipeInput = (callee: Node | undefined, args: Node[], scope: Scope) => {
  const imported = valueImport(callee, scope);
  const name = imported?.members.join(".");

  if (
    (imported?.source === "effect/Function" && name === "pipe") ||
    (imported?.source === "effect" &&
      (name === "pipe" || name === "Function.pipe"))
  ) {
    return args;
  }

  if (
    callee?.type === "MemberExpression" &&
    !callee.computed &&
    callee.property?.name === "pipe" &&
    callee.object
  ) {
    return [callee.object, ...args];
  }
};

const durationCall = (node: Node, scope: Scope) => {
  const args = node.arguments ?? [];

  if (args.some((arg) => arg.type === "SpreadElement")) {
    return false;
  }

  const name = durationExport(node.callee, scope);

  if (name) {
    return (
      ((durationConstructors.has(name) || unaryDuration.has(name)) &&
        args.length === 1) ||
      (dualDuration.has(name) && args.length === 2)
    );
  }

  const [input, ...steps] = pipeInput(node.callee, args, scope) ?? [];

  return input && steps.every((step) => isDurationTransform(step, scope))
    ? input
    : false;
};

const durationValue = (node: Node | undefined, scope: Scope): boolean => {
  if (!node) {
    return false;
  }

  if (node.type === "CallExpression") {
    const proof = durationCall(node, scope);

    return proof === true || (proof !== false && durationValue(proof, scope));
  }

  if (
    ["TSAsExpression", "TSSatisfiesExpression", "TSNonNullExpression"].includes(
      node.type
    )
  ) {
    return durationValue(node.expression, scope);
  }

  const name = durationExport(node, scope);

  return Boolean(name && durationConstants.has(name));
};

const controlName = ({ node, scope }: NodePath, path: string) => {
  const [config] = node.arguments ?? [];

  if (
    node.arguments?.length !== 1 ||
    config?.type !== "ObjectExpression" ||
    config.properties?.some(
      (property) => property.computed || property.type === "SpreadElement"
    )
  ) {
    return;
  }

  const imported = valueImport(node.callee, scope);

  if (
    !imported ||
    imported.members.join(".") !== "control" ||
    !/^\.{1,2}\//u.test(imported.source) ||
    pathUtil.posix.join(pathUtil.posix.dirname(path), imported.source) !==
      "packages/opencode-directorate/test/controls/control.ts"
  ) {
    return;
  }

  const ids = config.properties?.filter(
    (property) => named(property.key) === "id"
  );

  const [id] = ids ?? [];

  if (
    ids?.length === 1 &&
    id?.type === "ObjectProperty" &&
    id.value?.type === "StringLiteral"
  ) {
    return named(id.value);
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

const durationCandidates = (
  parsed: Parsed,
  declarations: ReadonlyMap<Node, string>
) => {
  const candidates = new Map<Node, Node>();

  if (
    !Array.isArray(parsed.program.body) ||
    !parsed.program.body.some(
      (node) =>
        node.type === "ImportDeclaration" &&
        ["effect", "effect/Duration"].includes(String(node.source?.value))
    )
  ) {
    return candidates;
  }

  for (const node of declarations.keys()) {
    // SAFETY: Babel object and class property values are expression nodes.
    const value =
      node.type === "ObjectProperty" || node.type === "ClassProperty"
        ? (node.value as Node | undefined)
        : node.init;

    if (
      value &&
      /^(?:CallExpression|Identifier|MemberExpression|TS(?:AsExpression|SatisfiesExpression|NonNullExpression))$/u.test(
        value.type
      )
    ) {
      candidates.set(node, value);
    }
  }

  return candidates;
};

const durationDeclarations = (
  parsed: Parsed,
  declarations: ReadonlyMap<Node, string>
) => {
  const candidates = durationCandidates(parsed, declarations);
  const durations = new Set<Node>();

  if (candidates.size > 0) {
    const visit = ({ node, scope }: NodePath) => {
      if (durationValue(candidates.get(node), scope)) {
        durations.add(node);
      }
    };

    traverse(parsed, {
      ClassProperty: visit,
      ObjectProperty: visit,
      VariableDeclarator: visit,
    });
  }

  return durations;
};

export const codeWitnesses = (
  path: string,
  source: string,
  mode: "code" | "test" | "control",
  names?: ReadonlySet<string>
): Witness[] => {
  const witnesses: Witness[] = [];
  const parsed = parse(path, source);

  if (
    mode === "test" &&
    names &&
    !nodes(parsed.program).some((node) => {
      const title = node.arguments?.[0];

      return (
        node.type === "CallExpression" &&
        title?.type === "StringLiteral" &&
        names.has(String(title.value))
      );
    })
  ) {
    return witnesses;
  }

  const tokens = codeTokens(parsed.tokens);
  const starts = new Map(tokens.map((token, index) => [token.start, index]));

  const add = (node: Node, name: string, kind: Witness["kind"]) =>
    witnesses.push({
      digest: witnessDigest(source, node, tokens, starts),
      kind,
      line: node.loc.start.line,
      name,
    });

  if (mode === "control") {
    traverse(parsed, {
      CallExpression: (call) => {
        const name = controlName(call, path);

        if (name && (!names || names.has(name))) {
          add(call.node, name, "control");
        }
      },
    });
  } else if (mode === "test") {
    const registrations = new Map<Node, Registration>();

    traverse(parsed, {
      CallExpression: (call) => {
        const registration = testRegistration(call, registrations);

        if (registration) {
          registrations.set(call.node, registration);

          if (
            !registration.suite &&
            (!names || names.has(registration.title))
          ) {
            add(call.node, registration.title, "test");
          }
        }
      },
    });
  } else {
    const declarations = new Map<Node, string>();

    for (const node of nodes(parsed.program)) {
      const name = codeName(node);

      if (name && (!names || names.has(name))) {
        declarations.set(node, name);
      }
    }

    const durations = durationDeclarations(parsed, declarations);

    for (const [node, name] of declarations) {
      add(node, name, durations.has(node) ? "duration" : "code");
    }
  }

  return witnesses;
};

const fenceAfter = (line: string, fence: string | undefined) => {
  const marker = /^ {0,3}(?<fence>`{3,}|~{3,})(?<tail>.*)$/u.exec(line)?.groups;

  if (!marker?.fence) {
    return fence;
  }

  if (!fence) {
    return marker.fence;
  }

  return marker.fence.startsWith(fence) && marker.tail?.trim() === ""
    ? undefined
    : fence;
};

export const protocolWitnesses = (source: string): Witness[] => {
  const lines = source.split(/\r?\n/u);

  const sections: {
    name: string;
    start: number;
    end: number;
    level: number;
    hasBody: boolean;
  }[] = [];

  const open: typeof sections = [];
  let fence: string | undefined;

  for (const [index, line] of lines.entries()) {
    const heading = fence
      ? undefined
      : /^ {0,3}(?<marks>#{1,6})[ \t]+(?<title>.+?)\s*#*\s*$/u.exec(line)
          ?.groups;

    if (heading?.title && heading.marks) {
      const level = heading.marks.length;

      while ((open.at(-1)?.level ?? 0) >= level) {
        const closed = open.pop();

        if (closed) {
          closed.end = index;
        }
      }

      const section = {
        end: lines.length,
        hasBody: false,
        level,
        name: heading.title,
        start: index,
      };

      sections.push(section);
      open.push(section);
    } else if (line.trim()) {
      for (const section of open) {
        section.hasBody = true;
      }
    }

    fence = fenceAfter(line, fence);
  }

  return sections
    .values()
    .filter(({ hasBody }) => hasBody)
    .map<Witness>(({ name, start, end }) => ({
      digest: digest(lines.slice(start, end).join("\n").trimEnd()),
      kind: "protocol",
      line: start + 1,
      name,
    }))
    .toArray();
};
