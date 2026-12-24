import { JsonPatch, JsonPointer, Match, Schema } from "effect";
import {
  applyEdits,
  createScanner,
  findNodeAtLocation,
  format,
  getNodeValue,
  modify,
  parseTree,
  printParseErrorCode,
  stripComments,
} from "jsonc-parser";
import type { Edit, JSONPath, Node, ParseError } from "jsonc-parser";

import { JsonObjectSchema } from "#platform/stored.ts";

const encodeDocumentValue = Schema.encodeSync(
  Schema.fromJsonString(Schema.Unknown)
);

const jsonc = { allowTrailingComma: true };
const isArrayNode = Schema.is(Schema.Literal("array"));
const isPropertyNode = Schema.is(Schema.Literal("property"));
const object = Schema.decodeUnknownSync(JsonObjectSchema);

const treeOf = (text: string) => {
  const errors: ParseError[] = [];
  const tree = parseTree(text, errors, jsonc);
  const [issue] = errors;

  if (issue || !tree) {
    throw new SyntaxError(
      issue
        ? `${printParseErrorCode(issue.error)} at offset ${issue.offset}`
        : "Expected a settings object"
    );
  }

  return tree;
};

export const parseSettingsDocument = (text: string) =>
  object(getNodeValue(treeOf(text)));

const pathOf = (tree: Node, pointer: string) => {
  const path: JSONPath = [];

  for (const token of pointer
    .slice(1)
    .split("/")
    .map(JsonPointer.unescapeToken)) {
    const parent = findNodeAtLocation(tree, path);
    path.push(isArrayNode(parent?.type) ? Number(token) : token);
  }

  return path;
};

const end = (node: Node) => node.offset + node.length;

/** Remove the member and one separator, including a possible trailing comma for a singleton. */
const removal = (tree: Node, path: JSONPath): Edit => {
  const node = findNodeAtLocation(tree, path);
  const member = isPropertyNode(node?.parent?.type) ? node?.parent : node;
  const parent = member?.parent;

  if (!member || !parent?.children) {
    throw new Error("Settings member to remove was not found");
  }

  const index = parent.children.indexOf(member);
  const previous = parent.children[index - 1];
  const next = parent.children[index + 1];
  const offset = previous ? end(previous) : parent.offset + 1;
  const until = previous ? end(member) : (next?.offset ?? end(parent) - 1);

  return { content: "", length: until - offset, offset };
};

/** Remove syntax, keeping the comment text and its surrounding whitespace in place. */
const keepComments = (text: string, edit: Edit): Edit => {
  const removed = text.slice(edit.offset, edit.offset + edit.length);

  if (stripComments(removed) === removed) {
    return edit;
  }

  const scanner = createScanner(removed, true);
  let trivia = "";

  while (scanner.getPosition() < removed.length) {
    const start = scanner.getPosition();
    scanner.scan();
    trivia += removed.slice(start, scanner.getTokenOffset());
  }

  return { ...edit, content: trivia + edit.content };
};

/** Append after any trailing comment on the previous member, keeping that comment with its value. */
const appendMember = (
  text: string,
  tree: Node,
  path: JSONPath,
  value: Schema.Json
) => {
  const parent = findNodeAtLocation(tree, path.slice(0, -1));

  if (!parent) {
    throw new Error("Settings container to edit was not found");
  }

  const last = parent.children?.at(-1);
  const close = end(parent) - 1;
  const offset = last ? end(last) : parent.offset + 1;
  const tail = text.slice(offset, close);
  const comma = last && !stripComments(tail).includes(",") ? "," : "";

  const key = isArrayNode(parent.type)
    ? ""
    : `${encodeDocumentValue(path.at(-1))}: `;

  const entry = key + encodeDocumentValue(value);

  const source =
    text.slice(0, offset) + comma + tail + entry + text.slice(close);

  const range = { offset: close + comma.length, length: entry.length + 1 };

  return applyEdits(
    source,
    format(source, range, { insertSpaces: true, tabSize: 2 })
  );
};

const applyChange = (text: string, change: JsonPatch.JsonPatchOperation) => {
  const tree = treeOf(text);
  const path = pathOf(tree, change.path);

  return Match.value(change).pipe(
    Match.discriminatorsExhaustive("op")({
      add: ({ value }) => appendMember(text, tree, path, value),
      remove: () => applyEdits(text, [keepComments(text, removal(tree, path))]),
      replace: ({ value }) =>
        applyEdits(
          text,
          modify(text, path, value, {}).map((edit) => keepComments(text, edit))
        ),
    })
  );
};

/** New and uncommented files use the schema encoder. In an annotated file only changed paths are edited. */
export const updateSettingsDocument = (current: string, encoded: string) => {
  const before = parseSettingsDocument(current);

  if (stripComments(current) === current) {
    return encoded;
  }

  const after = parseSettingsDocument(encoded);
  let text = current;

  for (const change of JsonPatch.get(before, after)) {
    text = applyChange(text, change);
  }

  if (JsonPatch.get(parseSettingsDocument(text), after).length > 0) {
    throw new Error(
      "Cannot update ambiguous settings keys without losing comments"
    );
  }

  return text;
};
