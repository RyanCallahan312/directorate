import { control, regression } from "../control.ts";

const renameViewGuard = (assertionId: string) => ({
  assertionId,
  caseId: "withheld-rename-views",
  file: "test/review-capture-suite/review-render.test.ts",
  title:
    "registered review tools withhold content renamed from a secret-like path",
});

export const seal = [
  control({
    edits: [
      {
        file: "src/seal/content.ts",
        find: "f.oldPath !== undefined && isSecret(f.oldPath) ? [f.path] : []",
        replace: "isSecret(f.path) ? [f.path] : []",
      },
    ],
    guards: [renameViewGuard("rename-read-withheld")],
    id: "RP1",
    mutation: "withholding considers only the destination name",
    rule: "a registered read withholds a post-image renamed from a secret-like path",
  }),
  control({
    edits: [
      {
        file: "src/seal/views.ts",
        find: `isWithheld(seal, p, "new", copied) ? \`\${p}  (withheld)\` : p`,
        replace: `isSecret(p) ? \`\${p}  (withheld)\` : p`,
      },
    ],
    guards: [renameViewGuard("rename-list-withheld")],
    id: "RP2",
    mutation: "the listing marks only literal secret-like names as withheld",
    rule: "the file listing marks renamed destinations whose content is withheld",
  }),
  control({
    edits: [
      {
        file: "src/seal/diff.ts",
        find: [
          '(piece.oldPath !== undefined && piece.oldPath !== ""',
          "? exclusionReason(piece.oldPath)",
          ": undefined) ??",
        ].join("\n"),
        replace: "",
      },
    ],
    guards: [renameViewGuard("rename-diff-withheld")],
    id: "RP3",
    mutation: "capture strips diff text only when the destination is excluded",
    rule: "the diff shows neither side of a rename from a secret-like path",
  }),
  control({
    edits: [
      {
        file: "src/seal/views.ts",
        find: 'return isWithheld(seal, file, "new", copied)',
        replace: "return isSecret(file)",
      },
    ],
    guards: [renameViewGuard("rename-grep-withheld")],
    id: "RP4",
    mutation: "search filters only literal secret-like names",
    rule: "matching lines in a renamed destination are withheld from search",
  }),
  control({
    edits: [
      {
        file: "src/seal/history.ts",
        find: 'HistoryKindSchema.pick(["blame", "show"])',
        replace: 'HistoryKindSchema.pick(["show"])',
      },
    ],
    guards: [renameViewGuard("rename-blame-withheld")],
    id: "RP5",
    mutation: "blame bypasses the history guard for paths renamed from secrets",
    rule: "blame withholds content renamed from a secret-like path",
  }),
  control({
    edits: [
      {
        file: "src/seal/history.ts",
        find: 'HistoryKindSchema.pick(["blame", "show"])',
        replace: 'HistoryKindSchema.pick(["blame"])',
      },
    ],
    guards: [renameViewGuard("rename-show-withheld")],
    id: "RP6",
    mutation:
      "path-scoped show bypasses the history guard for paths renamed from secrets",
    rule: "the historical patch for a rename from a secret-like path is withheld",
  }),
  control({
    edits: [
      {
        file: "src/seal/evidence.ts",
        find: "Effect.catchTags({ NotInSeal: orBase, Withheld: orBase })",
        replace:
          "Effect.catchTags({ NotInSeal: orBase, Withheld: () => Effect.void })",
      },
    ],
    guards: [renameViewGuard("rename-evidence-withheld")],
    id: "RP7",
    mutation:
      "evidence validation treats a withheld line as a successful lookup",
    rule: "a finding cannot cite evidence that comes from a withheld rename",
  }),
  control({
    edits: [
      {
        file: "src/seal/sessions.ts",
        find: "    if ((yield* recordedMarker(sessionID)) !== sealId) {",
        replace: "    if ((yield* recordedMarker(sessionID)) === undefined) {",
      },
    ],
    guards: [
      {
        failure: "the replacement review lost its session marker",
        file: "test/plugin-core/binding.test.ts",
        title:
          "abandoning files the prior review and leaves the new marker readable after reload",
      },
    ],
    id: "L5b",
    mutation:
      "a Binding's marker clear removes whatever seal the marker names, without comparing it to the closing review's",
    rule: "an old review's epilogue never erases a newer review's marker: the compare (Directive lead 5)",
  }),
  control({
    edits: [
      {
        file: "src/seal/session-routing.ts",
        find: `yield* read(\`the marker of \${sessionID}\`, recordedMarker(sessionID))`,
        replace: "yield* recordedMarker(sessionID)",
      },
    ],
    guards: [
      {
        failure: "permission.evaluate returned within 10s",
        file: "test/plugin-core/hook-bounds.test.ts",
        title:
          "a session outside The Directorate keeps the host's rules when the host and the disk never answer: its request is untouched, and a launch past the deadline is the host's to decide",
      },
    ],
    id: "H2",
    mutation:
      "a hook's lookup of the session's review reads the session's marker from the host with no bound",
    rule: "no Directorate hook waits on the host past its 10-second deadline: a host read on a hook path is bounded, and the hook takes its safe outcome when it is cut short (plan §2.3 step 3, R6)",
  }),
  regression({
    edits: [
      {
        file: "src/seal/session-routing.ts",
        find: `return yield* lookup<HookDeadlinePassed, never>(sessionID, (waited, wait) =>
          wait.pipe(beforeHookDeadline(waited))
        );`,
        replace: `return yield* lookup<HookDeadlinePassed, HookDeadlinePassed>(
          sessionID,
          (waited, wait) => wait.pipe(beforeHookDeadline(waited)),
          records.list().pipe(beforeHookDeadline("the seal store"), Effect.as(undefined))
        );`,
      },
    ],
    guards: [
      {
        failure: "a hook does not scan past missing hints and markers",
        file: "test/controls/fixtures/boundaries.test.ts",
        title:
          "a hook leaves an unhinted dispatch unresolved without scanning Records",
      },
      {
        assertionId: "missing-hints-and-markers-no-scan",
        caseId: "prefix-hook-no-scan",
        file: "test/plugin-core/hook-bounds.test.ts",
        title:
          "a dispatched session uses its parent's saved marker after restart and never scans for its review",
      },
    ],
    id: "H3",
    mutation:
      "a hook adds a deadline-bounded store scan to its fallback for a dispatched session without a usable hint",
    rule: "a hook never scans the store, even without a usable session hint",
  }),
  control({
    edits: [
      {
        file: "src/seal/session-routing.ts",
        find: `? read(\`the seal \${id}\`, records.find(id)).pipe(`,
        replace: "? records.find(id).pipe(",
      },
    ],
    guards: [
      {
        failure: "permission.evaluate returned within 10s",
        file: "test/plugin-core/hook-bounds.test.ts",
        title:
          "a Directorate dispatch for an unlocked review is decided at once from its live actor, even with the host and the disk wedged; one whose review cannot be confirmed within 10 seconds is refused, retryably",
      },
      {
        failure: "session.context returned within 10s",
        file: "test/plugin-core/hook-bounds.test.ts",
        title:
          "a Directorate agent's request for an unlocked review is built at once from its live actor, even with the host and the disk wedged; one whose review cannot be resolved within 10 seconds is built as at lockdown",
      },
    ],
    id: "Q3",
    mutation:
      "a hook's lookup of the session's review loads the seal from the local disk with no bound",
    rule: "no Directorate hook waits more than 10 seconds, on the local disk either: a seal a hook loads is read within its deadline (acceptance audit defect 3)",
  }),
];
