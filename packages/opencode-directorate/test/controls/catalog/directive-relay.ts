import { control } from "../control.ts";

const relayGuard = (assertionId: string) => ({
  assertionId,
  caseId: "directive-relay",
  file: "test/plugin-review/relay.test.ts",
  title:
    "the Liaison's caller reads the filed Directive verbatim, once, where the Liaison put its marker",
});

export const directiveRelay = [
  control({
    edits: [
      {
        file: "src/index.ts",
        find: "  yield* registerDirectiveRelay();\n",
        replace: "",
      },
    ],
    guards: [relayGuard("relayed-verbatim-once")],
    id: "DR1",
    mutation: "the plugin registers no Directive relay",
    rule: "a Liaison's caller reads the filed Directive in place of its marker, without any model typing it out",
  }),
  control({
    edits: [
      {
        file: "src/report/relay.ts",
        find: "if (!found?.reportedAt || found.ownerSession !== liaison) {",
        replace: "if (!found?.reportedAt) {",
      },
    ],
    guards: [relayGuard("foreign-marker-left")],
    id: "DR2",
    mutation: "a result from any session relays the Directive its marker names",
    rule: "only the Liaison that filed a Directive relays it: a marker in another session's result stays a marker",
  }),
  control({
    edits: [
      {
        file: "src/report/relay-marker.ts",
        find: "return Option.getOrElse(directive, () => marker);",
        replace:
          "return marker.replace(marker, Option.getOrElse(directive, () => marker));",
      },
    ],
    guards: [
      {
        assertionId: "directive-byte-for-byte",
        caseId: "directive-marker",
        file: "test/contracts.test.ts",
        title:
          "the Directive marker: callers' histories keep its spelling, and it relays the filed Directive byte for byte",
      },
    ],
    id: "DR3",
    mutation:
      "the relay reads replacement patterns in the Directive as instructions",
    rule: "the relayed Directive is the filed text byte for byte",
  }),
];
