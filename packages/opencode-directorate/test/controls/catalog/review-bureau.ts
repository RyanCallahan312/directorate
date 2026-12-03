import { control } from "../control.ts";

export const reviewBureau = [
  control({
    edits: [
      {
        file: "src/workflow/review/door-access.ts",
        find: 'return finished(undefined, "cancelled");\n          }\n\n          const committed = yield* base.commit(sealId, staged.value);',
        replace:
          'return finished(undefined, "cancelled");\n          }\n\n          const committed = { seal: staged.value.revision?.seal ?? staged.value.seal, version: undefined };',
      },
    ],
    guards: [
      {
        file: "test/plugin-lifecycle/review-actor-handover.test.ts",
        title:
          "two activations sharing a state root hand a review's writer over on demand, mid-review, and back",
      },
    ],
    id: "P1",
    mutation:
      "a door job hands the actor the revision it staged without committing it, and the actor adopts it",
    rule: "Invariant W: a Review transition adopts only what its durable commit wrote (plan §7 control 1)",
  }),
  control({
    edits: [
      {
        file: "src/workflow/review/effect/wake.ts",
        find: "  if (awaitingAcknowledgement) {",
        replace: "  if (false) {",
      },
    ],
    guards: [
      {
        file: "test/plugin-review/recovery.test.ts",
        title:
          "standalone review recovery never sends again a wake whose admission is uncertain, and records one the host's history shows",
      },
    ],
    id: "P2b",
    mutation:
      "a recovery wake whose intent was saved but whose admission was not is sent again",
    rule: "never resend after an uncertain admission: the Review's recovery wake (plan §7 control 2)",
  }),
  control({
    edits: [
      {
        file: "src/workflow/review/observer/machine/machine.ts",
        find: '          isOver(event.output) ? { target: "ended" } : { target: "locating" },',
        replace:
          '          isOver(event.output) ? { target: "ended" } : { target: "ended" },',
      },
    ],
    guards: [
      {
        file: "test/review-services/review-observe-handover.test.ts",
        title:
          "a waiter spanning a handover between two activations wakes only once its run ends, and never takes the writer back",
      },
    ],
    id: "D8",
    mutation:
      "the observer machine ends its observation when the writer it follows stops, instead of locating the review's next writer",
    rule: "an observer follows the review across a change of writer (Directive 8)",
  }),
  control({
    edits: [
      {
        file: "src/workflow/review/active-seal.ts",
        find: "          holder !== undefined || Option.isSome(local) || bound.has(sealId)",
        replace: "          Option.isSome(local) || bound.has(sealId)",
      },
    ],
    guards: [
      {
        file: "test/review-services/review-actor.test.ts",
        title:
          "retention keeps an aged review whose actor runs, here or in another activation, and removes an unclaimed one",
      },
    ],
    id: "D9",
    mutation:
      "`claimed` ignores the process-wide Claims table: only this activation's actor or bound sessions count",
    rule: "retention never removes a review with a live writer anywhere in the process (Directive 9)",
  }),
  control({
    edits: [
      {
        file: "src/workflow/review/reconciliation.ts",
        find: "    Effect.map(([open, reported]) => [...open, ...reported]),",
        replace: "    Effect.map(([open]) => [...open]),",
      },
    ],
    guards: [
      {
        file: "test/review-services/review-actor.test.ts",
        title:
          "boot finishes a filing whose epilogue a stop cut short: its running children stop, and the note it is owed goes",
      },
    ],
    id: "L2",
    mutation:
      "boot adopts only open reviews, never a reported one whose filing epilogue is still owed",
    rule: "boot finishes a filing epilogue a stop cut short (Directive lead 2)",
  }),
  control({
    edits: [
      {
        file: "src/workflow/review/effect/wake.ts",
        find: "      .context({ sessionID })\n      .pipe(boundRecoveryHostRead);",
        replace: "      .context({ sessionID })\n      .pipe(Effect.asSome);",
      },
    ],
    guards: [
      {
        file: "test/review-services/review-wake-bound.test.ts",
        title:
          "a host read that never answers during a recovery wake does not keep the writer alive past its activation's close",
      },
    ],
    id: "L4",
    mutation:
      "the recovery wake reads the Liaison's history without a bound, inside its uninterruptible region",
    rule: "every host call inside an uninterruptible region is bounded (Directive lead 4)",
  }),
  control({
    edits: [
      {
        file: "src/workflow/review/session-ports.ts",
        find: "          onSome: (clear) => clear(owner, seal.id),",
        replace: "          onSome: () => base.removeMarkerIf(owner, seal.id),",
      },
    ],
    guards: [
      {
        file: "test/dispatch-services/binding-markers.test.ts",
        title:
          "an old review's epilogue in one activation cannot erase the newer review's marker another activation wrote",
      },
    ],
    id: "L5",
    mutation:
      "a review's epilogue removes its owner's marker itself (read, compare, remove, in its own activation) instead of through the session's Binding, which serializes every write of it process-wide",
    rule: "an old review's epilogue never erases a newer review's marker (Directive lead 5)",
  }),
  control({
    edits: [
      {
        file: "src/workflow/review/bureau.ts",
        find: "export const armedReviewLayer = layerOf(true);",
        replace: "export const armedReviewLayer = layerOf(false);",
      },
    ],
    guards: [
      {
        file: "test/review-services/review-actor.test.ts",
        title:
          "the activation's bureau is armed as it is built: a review it brings up does its unattended work with no arm call",
      },
    ],
    id: "I5",
    mutation:
      "the activation's bureau comes up unarmed, waiting for an `arm` nothing sends",
    rule: "the activation's bureau is armed as it is built, before any review can come up (integration lane)",
  }),
  control({
    edits: [
      {
        file: "src/workflow/review/reconciliation.ts",
        find: "      seal.host === host.location.directory ||",
        replace: "      true ||",
      },
    ],
    guards: [
      {
        file: "test/plugin-lifecycle/home-adoption.test.ts",
        title:
          "a review opened in Location A is not adopted or woken by Location B, at boot or after a gap in its events, and is served by B on a direct tool call",
      },
    ],
    id: "I6",
    mutation:
      "every review is home: boot and a gap adopt another Location's reviews",
    rule: "boot and the gap adopt only this Location's reviews (plan R2, R3; integration lane)",
  }),
  control({
    edits: [
      {
        file: "src/workflow/review/bureau.ts",
        find: "  const launches = reviewLaunches(\n    office.keys,\n    office.actor,\n    claims,\n    carryover,\n    base.store,\n    nextRequest\n  );",
        replace:
          "  const launches = reviewLaunches(\n    office.keys,\n    office.actor,\n    claims,\n    carryover,\n    base.store,\n    nextRequest,\n    reviewWriterViews(office).hydrateReview\n  );",
      },
      {
        file: "src/workflow/review/launches.ts",
        find: "  nextRequest: (kind: string) => RequestId\n) => {",
        replace:
          "  nextRequest: (kind: string) => RequestId,\n  adopt: (id: SealId) => Effect.Effect<void, unknown>\n) => {",
      },
      {
        file: "src/workflow/review/launches.ts",
        find: "    takeOrigin: takeOrigin(runningLaunches, carryover, running, nextRequest),",
        replace:
          "    takeOrigin: takeOrigin(runningLaunches, carryover, running, nextRequest, adopt),",
      },
      {
        file: "src/workflow/review/launches.ts",
        find: "    nextRequest: (kind: string) => RequestId\n  ) =>",
        replace:
          "    nextRequest: (kind: string) => RequestId,\n    adopt: (id: SealId) => Effect.Effect<void, unknown>\n  ) =>",
      },
      {
        file: "src/workflow/review/launches.ts",
        find: "      if (sealId === undefined) {\n        return hinted;\n      }",
        replace:
          "      if (sealId === undefined) {\n        if (hinted !== undefined) {\n          yield* adopt(hinted).pipe(Effect.ignore);\n        }\n\n        return hinted;\n      }",
      },
    ],
    guards: [
      {
        file: "test/dispatch-services/dispatch-origin.test.ts",
        title:
          "a subagent result returned while another activation holds its review, busy, comes back within 10 seconds: that activation keeps the writer, and the result settles the launch once the review is free",
      },
    ],
    id: "F1",
    mutation:
      "`takeOrigin` brings the review a launch hint names up here (claiming it, and asking its holder to hand it over) before answering the hook",
    rule: "a hook's origin lookup never brings a review up or claims it, and the hook returns within 10 s while another activation keeps the writer (final audit defect 1; plan §2.3, R6)",
  }),
  control({
    edits: [
      {
        file: "src/workflow/review/reconciliation.ts",
        find: '            Effect.catchTag("MailroomClosed", () => Effect.succeed(true)),',
        replace:
          '            Effect.catchTag("MailroomClosed", () => Effect.succeed(false)),',
      },
    ],
    guards: [
      {
        file: "test/review-services/review-boot.test.ts",
        title:
          "a boot whose adoptions the standing-down activation refused fails, and adopts once the activation takes commands again",
      },
    ],
    id: "F2b",
    mutation:
      "an adoption the activation refused is swallowed: the boot reports ready having adopted nothing",
    rule: "a boot whose adoptions were refused fails, and the Station runs it again (final audit defect 2)",
  }),
  control({
    edits: [
      {
        file: "src/workflow/review/reconciliation.ts",
        find: "  const told = (sealId: SealId) =>\n    mailroom.detach(\n",
        replace: "  const told = (sealId: SealId) =>\n    Effect.asVoid(\n",
      },
    ],
    guards: [
      {
        file: "test/review-services/review-boot.test.ts",
        title:
          "the gap marks every home review without waiting for one another activation holds and never hands over: that one is owed, and keeps its writer",
      },
    ],
    id: "F4",
    mutation:
      "the gap's `RECONCILE` to a review not running here waits for it to come up (a tell on the caller's fiber), instead of on the activation's own",
    rule: "the gap never waits for a review to come up, so it ends within the share deadline (final audit defect 4)",
  }),
  control({
    edits: [
      {
        file: "src/workflow/review/reconciliation.ts",
        find: "        ([session, sealId]) => hints.rehintSeal(session, sealId),\n",
        replace: "        () => Effect.void,\n",
      },
    ],
    guards: [
      {
        file: "test/plugin-core/hook-bounds.test.ts",
        title:
          "a dispatched session whose Liaison was taken over finds its review on a hook path by its hint, without a scan, even after a restart",
      },
    ],
    id: "H4",
    mutation:
      "boot adoption does not rebuild the session hints of an open home review's dispatched sessions after a restart",
    rule: "after a restart a hook still finds a dispatched session's review by its hint, which boot adoption rebuilds (plan R6)",
  }),
  control({
    edits: [
      {
        file: "src/workflow/review/prefix.ts",
        find: / {6}beforeHookDeadline\(`the settings of \$\{directory\}`\),\n/u,
        replace: "",
      },
    ],
    guards: [
      {
        file: "test/plugin-core/hook-bounds.test.ts",
        title:
          "the Liaison's settings line read from a disk that never answers returns within 10 seconds, without the line",
      },
    ],
    id: "Q3b",
    mutation:
      "the session prefix reads the Liaison's settings from the local disk with no bound",
    rule: "no Directorate hook waits more than 10 seconds, on the local disk either: the unfrozen settings line is read within the deadline (acceptance audit defect 3)",
  }),
  control({
    edits: [
      {
        file: "src/workflow/review/prefix.ts",
        find: "          yield* restrictUnconfirmedRequest(event);\n",
        replace: "",
      },
    ],
    guards: [
      {
        file: "test/plugin-core/hook-bounds.test.ts",
        title:
          "a Directorate agent's request for an unlocked review is built at once from its live actor, even with the host and the disk wedged; one whose review cannot be resolved within 10 seconds is built as at lockdown",
      },
      {
        file: "test/plugin-core/hook-bounds.test.ts",
        title:
          "a Directorate agent's request for a locked review is built at once from its live actor, even with the host and the disk wedged; one whose review cannot be resolved within 10 seconds is built as at lockdown",
      },
    ],
    id: "Q4b",
    mutation:
      "a Directorate agent's request whose review cannot be resolved in time goes with every tool and no notice",
    rule: "budget enforcement fails closed: a Directorate agent's request whose review the hook cannot resolve in time is built as at lockdown (acceptance audit defect 4)",
  }),
  control({
    edits: [
      {
        file: "src/workflow/review/session-ports.ts",
        find: "    hinted,\n    hintedSeal: base.hintedSeal,\n",
        replace: "    hinted: base.hinted,\n    hintedSeal: base.hintedSeal,\n",
      },
    ],
    guards: [
      {
        file: "test/plugin-core/hook-bounds.test.ts",
        title:
          "a Directorate dispatch for an unlocked review is decided at once from its live actor, even with the host and the disk wedged; one whose review cannot be confirmed within 10 seconds is refused, retryably",
      },
      {
        file: "test/plugin-core/hook-bounds.test.ts",
        title:
          "a Directorate agent's request for a locked review is built at once from its live actor, even with the host and the disk wedged; one whose review cannot be resolved within 10 seconds is built as at lockdown",
      },
    ],
    id: "Q4c",
    mutation:
      "a hook looks the session's review up on the host and the disk even when the review its hint names runs here",
    rule: "the common case never waits: a hook decides from the hinted review's live actor, with no host or disk read (acceptance audit defect 4)",
  }),
];
