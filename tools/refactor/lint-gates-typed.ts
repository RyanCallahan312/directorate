import path from "node:path";

import type {
  BindingName,
  Identifier,
  Node,
  SourceFile,
} from "typescript/unstable/ast";
import * as ast from "typescript/unstable/ast/is";
import { TypeFlags } from "typescript/unstable/sync";
import type { Project, Type } from "typescript/unstable/sync";

import {
  rawTimeMessage,
  timeName,
} from "../oxlint/directorate/rules/time-name.ts";
import type { LintFinding, LintObservation } from "./lint-gates.ts";

const timeBindings = (source: SourceFile) => {
  const names: Identifier[] = [];

  const collect = (binding: BindingName, key = ""): void => {
    if (ast.isIdentifier(binding)) {
      if (timeName.test(binding.text) || timeName.test(key)) {
        names.push(binding);
      }
    } else if (ast.isObjectBindingPattern(binding)) {
      for (const element of binding.elements) {
        if (element.dotDotDotToken || !element.name) {
          continue;
        }

        const property = element.propertyName;

        const field =
          property &&
          ast.isComputedPropertyName(property) &&
          ast.isStringLiteral(property.expression)
            ? property.expression
            : property;

        const name =
          field && (ast.isIdentifier(field) || ast.isStringLiteral(field))
            ? field.text
            : "";

        collect(element.name, name);
      }
    }
  };

  const visit = (node: Node): void => {
    if (ast.isParameterDeclaration(node) && !node.dotDotDotToken) {
      collect(node.name);
    }

    node.forEachChild(visit);
  };

  visit(source);

  return names;
};

const absent = new Set([TypeFlags.Undefined, TypeFlags.Null, TypeFlags.Void]);

const rawNumber = (type: Type): boolean => {
  if (!type.isUnionType()) {
    return type.flags === TypeFlags.Number;
  }

  // A richer input type such as Duration.Input is not itself a raw number.
  const present = type.getTypes().filter((part) => !absent.has(part.flags));

  return present.length > 0 && present.every(rawNumber);
};

const addTypedFindings = (
  project: Project,
  source: SourceFile,
  row: LintObservation
): LintObservation => {
  const names = timeBindings(source);

  if (names.length === 0) {
    return row;
  }

  const types = project.checker.getTypeAtLocation(names);

  const seen = new Set(
    row.findings.filter(({ gate }) => gate === "G7").map(({ offset }) => offset)
  );

  const typed: LintFinding[] = [];

  for (const [index, name] of names.entries()) {
    const type = types[index];

    if (!type || !rawNumber(type)) {
      continue;
    }

    const start = name.getStart(source);
    const offset = Buffer.byteLength(source.text.slice(0, start));

    if (seen.has(offset)) {
      continue;
    }

    const { line, character } = source.getLineAndCharacterOfPosition(start);

    seen.add(offset);
    typed.push({
      column: character + 1,
      gate: "G7",
      line: line + 1,
      message: rawTimeMessage,
      offset,
    });
  }

  if (typed.length === 0) {
    return row;
  }

  return {
    ...row,
    counts: { ...row.counts, G7: row.counts.G7 + typed.length },
    findings: [...row.findings, ...typed].toSorted(
      (a, b) => a.offset - b.offset || a.gate.localeCompare(b.gate)
    ),
  };
};

/** Reuse the caller's TS7 project. Files outside that project retain their syntax-only observations. */
export const observeTypedRawTime = (
  project: Project,
  observations: readonly LintObservation[],
  cwd: string
) =>
  observations.map((row) => {
    const source = project.program.getSourceFile(
      path.join(cwd, "packages/opencode-directorate", row.file)
    );

    return source ? addTypedFindings(project, source, row) : row;
  });
