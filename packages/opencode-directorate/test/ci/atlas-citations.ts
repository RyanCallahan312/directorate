import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { SyntaxKind } from "typescript/unstable/ast";
import type { Node, SourceFile } from "typescript/unstable/ast";
import { createScanner } from "typescript/unstable/ast/scanner";
import { createVirtualFileSystem } from "typescript/unstable/fs";
import { API } from "typescript/unstable/sync";

const trees = { Source: "src", Tests: "test" } as const;

export type CitationKind = keyof typeof trees;

export const isModule = (file: string) => /\.[cm]?[jt]sx?$/u.test(file);

const codeLines = (file: SourceFile) => {
  // Skip context-sensitive literals whole: the scanner would otherwise read
  // comment markers inside a regular expression, template continuation or JSX.
  const literals = new Map<number, number>();

  const visit = (node: Node) => {
    if (
      node.kind === SyntaxKind.RegularExpressionLiteral ||
      node.kind === SyntaxKind.TemplateHead ||
      node.kind === SyntaxKind.TemplateMiddle ||
      node.kind === SyntaxKind.TemplateTail ||
      node.kind === SyntaxKind.JsxText
    ) {
      literals.set(node.getStart(), node.end);
    }

    node.forEachChild(visit);
  };

  visit(file);
  const scanner = createScanner(false, file.languageVariant, file.text);
  const parts: string[] = [];
  let from = 0;

  for (
    let kind = scanner.scan();
    kind !== SyntaxKind.EndOfFile;
    kind = scanner.scan()
  ) {
    const start = scanner.getTokenStart();
    const literalEnd = literals.get(start);

    if (literalEnd !== undefined) {
      scanner.resetTokenState(literalEnd);
    } else if (
      kind === SyntaxKind.SingleLineCommentTrivia ||
      kind === SyntaxKind.MultiLineCommentTrivia
    ) {
      const end = scanner.getTokenEnd();

      parts.push(
        file.text.slice(from, start),
        file.text.slice(start, end).replaceAll(/[^\r\n\u2028\u2029]/gu, "\0")
      );
      from = end;
    }
  }

  parts.push(file.text.slice(from));

  return parts.join("").split(/\r\n|[\r\n\u2028\u2029]/u);
};

const indexModules = (
  files: readonly string[],
  read: (file: string) => string
) => {
  const cwd = path.resolve("/atlas");
  const config = path.join(cwd, "tsconfig.json");

  const sources = files.map(
    (file) => [path.join(cwd, file), read(file)] as const
  );

  const fs = createVirtualFileSystem(
    Object.fromEntries([
      ...sources,
      [
        config,
        JSON.stringify({
          compilerOptions: {
            allowJs: true,
            noLib: true,
            noResolve: true,
            types: [],
          },
          files,
        }),
      ],
    ])
  );

  const api = new API({ cwd, fs });

  try {
    using snapshot = api.updateSnapshot({ openProjects: [config] });
    const program = snapshot.getProject(config)?.program;

    return files.map((file) => {
      const source = program?.getSourceFile(path.join(cwd, file));

      if (!source) {
        throw new Error(`Could not read module ${file} for atlas citations.`);
      }

      return { file, lines: codeLines(source) };
    });
  } finally {
    api.close();
  }
};

const fieldLines = (kind: CitationKind, chart: string, text: string) => {
  const fields = [
    ...text.matchAll(
      new RegExp(`^[ \\t]*%% ${kind}:(?<value>[^\\r\\n]*)`, "gmu")
    ),
  ];

  if (fields.length === 0) {
    throw new Error(`${chart}: add a %% ${kind}: citation.`);
  }

  return fields.map(({ groups }) => {
    const anchor = groups?.value?.trim() ?? "";

    if (!anchor || /^[^\s]+#L\d+(?:-L\d+)?@/u.test(anchor)) {
      throw new Error(
        `${chart}: %% ${kind}: needs one code anchor, without a path or range: ${anchor}`
      );
    }

    return anchor;
  });
};

export const citationResolver = (
  paths: Iterable<string>,
  read: (file: string) => string
) => {
  const modules = [...paths]
    .filter((file) => /^(?:src|test)\//u.test(file) && isModule(file))
    .toSorted();

  const index = indexModules(modules, read);

  return (kind: CitationKind, chart: string) =>
    fieldLines(kind, chart, read(chart)).map((anchor) => {
      const matches = index.flatMap(({ file, lines }) =>
        file.startsWith(`${trees[kind]}/`)
          ? lines.flatMap((line, i) =>
              line.includes(anchor) ? [{ file, line: i + 1 }] : []
            )
          : []
      );

      const [match] = matches;

      if (!match || matches.length !== 1) {
        throw new Error(
          `${chart}: %% ${kind}: anchor ${JSON.stringify(anchor)} must name exactly one line of code. Found ${matches.map(({ file, line }) => `${file}:${line}`).join(", ") || "none"}.`
        );
      }

      return { anchor, ...match };
    });
};

const pkg = path.resolve(import.meta.dirname, "../..");
const read = (file: string) => readFileSync(path.join(pkg, file), "utf-8");

export const readAtlasCitations = () => {
  const files = Object.values(trees).flatMap((tree) =>
    readdirSync(path.join(pkg, tree), { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) =>
        path
          .relative(pkg, path.join(entry.parentPath, entry.name))
          .split(path.sep)
          .join("/")
      )
  );

  const resolve = citationResolver(files, read);

  return Object.fromEntries(
    files
      .filter((file) => /^src\/statecharts\/\d\d-[^/]+\.mmd$/u.test(file))
      .toSorted()
      .map((chart) => [
        path.basename(chart),
        { Source: resolve("Source", chart), Tests: resolve("Tests", chart) },
      ])
  );
};

if (import.meta.main) {
  process.stdout.write(JSON.stringify(readAtlasCitations()));
}
