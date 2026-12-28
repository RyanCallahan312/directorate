import type { ToolHooks } from "@opencode/plugin/effect/tool";
import {
  DateTime,
  Deferred,
  Effect,
  Match,
  Option,
  Predicate,
  Result,
  Schema,
} from "effect";

import { dispatchableNamed } from "#agents/agent.ts";
import {
  assignedLens,
  bindVerification,
  InvalidAssignment,
  verificationIds,
  decodeAssignment,
  registeredRun,
  unassignedRun,
} from "#dispatch/assignment.ts";
import { LaunchOrigins } from "#dispatch/ports.ts";
import { awaitPostedWrite, hookWrite } from "#dispatch/post.ts";
import { PrepSessions } from "#dispatch/prep.ts";
import { followUpPrompt, isLaunching, launchTitle } from "#dispatch/run.ts";
import { launched, resumed, returned } from "#dispatch/settlement.ts";
import { orWarn } from "#platform/error.ts";
import { SessionIdSchema } from "#platform/host-id.ts";
import type { CallId, SessionId } from "#platform/host-id.ts";
import {
  beforeHookDeadline,
  bindHostAdapter,
  Host,
  HookRefused,
  isSubagentTool,
  pastHookDeadline,
} from "#platform/platform.ts";
import { Records } from "#records/records.ts";
import { withBrief } from "#review/brief.ts";
import type { SealId } from "#seal/seal-id.ts";
import { HookSessionRouting, ReviewDoor } from "#seal/seal.ts";

const invalidAssignment = Schema.is(InvalidAssignment);

const RegistrationRaceSchema = Schema.Literals([
  "seatSelectionStarted",
  "hookMovedOn",
]);

const decodeChildMeta = Schema.decodeUnknownOption(
  Schema.Struct({
    sessionID: Schema.optional(SessionIdSchema),
    status: Schema.optional(Schema.String),
  })
);

const ChildStatusSchema = Schema.Literals(["completed", "failed"]);
const reportsCompleted = Schema.is(ChildStatusSchema.pick(["completed"]));
const reportsFailed = Schema.is(ChildStatusSchema.pick(["failed"]));

const encodeReturnedContent = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Unknown)
);

const callResult = Match.type<ToolHooks["execute.after"]>().pipe(
  Match.discriminatorsExhaustive("status")({
    completed: (ev) => ({ errored: false, result: ev.result }),
    error: () => ({ errored: true, result: undefined }),
  })
);

const subagentOutcome = (
  errored: boolean,
  reported: string | undefined,
  text: string
) => {
  if (errored) {
    return "failed";
  }

  if (reportsCompleted(reported) || /state=\\?"completed/u.test(text)) {
    return "completed";
  }

  if (
    /state=\\?"(?:failed|error|interrupted)/u.test(text) ||
    reportsFailed(reported)
  ) {
    return "failed";
  }

  return "running";
};

const launchPorts = Effect.gen(function* captureLaunchPorts() {
  const routing = yield* HookSessionRouting;
  const origins = yield* LaunchOrigins;
  const { post } = yield* ReviewDoor;
  const prep = yield* PrepSessions;

  return { origins, post, prep, routing };
});

type LaunchPorts = Effect.Success<typeof launchPorts>;

const resumeOnToolCall = Effect.fnUntraced(function* resumeOnToolCall(
  ports: LaunchPorts,
  findSeal: Records["Service"]["find"],
  ev: ToolHooks["execute.before"]
) {
  const id = yield* ports.routing.hintedSeal(ev.sessionID);

  if (!id || !dispatchableNamed(ev.agent)) {
    return;
  }

  const recordedSeal = yield* findSeal(id).pipe(
    beforeHookDeadline(`the seal ${id}`),
    pastHookDeadline(undefined, "its next tool call marks it running")
  );

  if (!recordedSeal || !resumed(recordedSeal, ev.sessionID)) {
    return;
  }

  const marked = yield* hookWrite(
    ports,
    id,
    `could not mark ${ev.sessionID} running in ${id}`,
    ({ seal: s }) =>
      Effect.succeed({ out: undefined, seal: resumed(s, ev.sessionID) })
  );

  yield* awaitPostedWrite(marked.afterHandled);
});

const recordLaunch = Effect.fnUntraced(function* recordLaunch(
  ports: LaunchPorts,
  ev: ToolHooks["execute.before"]
) {
  const assignment = Option.getOrUndefined(decodeAssignment(ev.input));

  if (!assignment) {
    return yield* Effect.undefined;
  }

  const ids = verificationIds(assignment);

  const seal = yield* ports.routing
    .hinted(ev.sessionID)
    .pipe(pastHookDeadline(undefined, "the launch goes as the host sent it"));

  if (!seal) {
    if (ids) {
      return yield* new HookRefused({
        message:
          "Cannot confirm an active review for this verification batch. Check readiness first.",
      });
    }

    return yield* Effect.undefined;
  }

  if (seal.awaitsIntent) {
    return yield* new HookRefused({
      message: "Confirm the review plan before dispatch.",
    });
  }

  const bound = assignedLens(assignment, seal);

  if (Result.isFailure(bound)) {
    return yield* new HookRefused({ message: bound.failure.message });
  }

  const lens = bound.success;
  const startedAt = yield* DateTime.now;
  const decided = yield* Deferred.make<typeof RegistrationRaceSchema.Type>();

  const { afterHandled: write } = yield* hookWrite(
    ports,
    seal.id,
    `could not register ${assignment.agent} in ${seal.id}`,
    ({ seal: s, ledger }) =>
      Effect.gen(function* register() {
        const waited = yield* Deferred.succeed(
          decided,
          RegistrationRaceSchema.make("seatSelectionStarted")
        );

        const run = registeredRun(
          assignment,
          ev.id,
          startedAt,
          s,
          waited,
          lens
        );

        if (ids && !waited) {
          return {
            out: new InvalidAssignment({
              message: "The hook left before verification could be assigned.",
            }),
          };
        }

        const boundRun = ids
          ? bindVerification(run, ids, s, yield* ledger)
          : run;

        if (invalidAssignment(boundRun)) {
          return { out: boundRun };
        }

        return { out: boundRun, seal: launched(s, boundRun) };
      }),
    (saved) =>
      saved && !invalidAssignment(saved)
        ? ports.origins.launch(ev.id, seal.id, ev.sessionID)
        : Effect.void
  );

  const first = yield* awaitPostedWrite(write);
  let answer = first;

  if (Option.isNone(first)) {
    const gaveUp = yield* Deferred.succeed(
      decided,
      RegistrationRaceSchema.make("hookMovedOn")
    );

    answer = gaveUp
      ? Option.some(unassignedRun(assignment, ev.id, startedAt, lens))
      : yield* awaitPostedWrite(write);
  }

  const launch = Option.getOrUndefined(answer);

  if (invalidAssignment(launch)) {
    return yield* new HookRefused({ message: launch.message });
  }

  if (ids && !launch?.verification) {
    const endedAt = yield* DateTime.now;

    // Invariant: a posted registration can commit after the hook loses its reply. Withdraw that exact launch in writer order.
    yield* hookWrite(
      ports,
      seal.id,
      `could not withdraw ${ev.id} in ${seal.id}`,
      ({ seal: current }) =>
        Effect.sync(() => {
          const own = current.children.find(
            (run) =>
              run.call === ev.id &&
              isLaunching(run) &&
              DateTime.Equivalence(run.startedAt, startedAt)
          );

          return {
            out: undefined,
            seal: own
              ? returned(current, ev.id, undefined, "failed", endedAt, true)
                  .seal
              : undefined,
          };
        }),
      () => Effect.asVoid(ports.origins.takeOrigin(ev.id))
    );

    return yield* new HookRefused({
      message: `Could not confirm verification call ${ev.id}. Inspect readiness before assigning this work again.`,
    });
  }

  const seeded =
    launch && !launch.followUp && ports.prep.seeds(launch.agent)
      ? yield* ports.prep
          .seed(seal, {
            agent: launch.agent,
            parent: ev.sessionID,
            title: launchTitle(launch),
          })
          .pipe(
            beforeHookDeadline(`seeding ${launch.agent}'s session`),
            pastHookDeadline(
              Option.none<SessionId>(),
              "the specialist starts without the prep prefix"
            )
          )
      : Option.none<SessionId>();

  // Invariant: the brief reaches a fresh worker once: in a seeded session's prep prefix, or else in its assignment.
  if (launch && Predicate.isObject(ev.input)) {
    const modelFields =
      launch.model !== undefined && launch.model !== ""
        ? { model: launch.model }
        : {};

    ev.input = launch.followUp
      ? { ...ev.input, prompt: followUpPrompt(launch) }
      : {
          ...ev.input,
          description: launchTitle(launch),
          ...modelFields,
          ...Option.match(seeded, {
            onNone: () => ({
              prompt: seal.brief
                ? withBrief(launch.prompt, seal.brief)
                : launch.prompt,
            }),
            onSome: (sessionID) => ({ sessionID }),
          }),
        };
  }

  return yield* Effect.undefined;
});

const stopUnowned = Effect.fn("Directorate.stopUnowned")(function* stopUnowned(
  routing: Pick<HookSessionRouting["Service"], "interrupt">,
  findSeal: Records["Service"]["find"],
  call: CallId,
  sealId: SealId | undefined,
  session: SessionId | undefined
) {
  const reported = sealId
    ? yield* findSeal(sealId).pipe(
        beforeHookDeadline(`the seal ${sealId}`),
        pastHookDeadline(
          undefined,
          "a child of a reported review is left running"
        )
      )
    : undefined;

  const launch = reported?.reportedAt
    ? reported.children.find((x) => x.call === call && isLaunching(x))
    : undefined;

  const child = session ?? launch?.session;

  if (launch && child) {
    yield* routing
      .interrupt(child)
      .pipe(
        beforeHookDeadline(`stopping ${child}`),
        pastHookDeadline(undefined, "the child may still be running")
      );
  }
});

const locateReturn = Effect.fnUntraced(function* locateReturn(
  ports: LaunchPorts,
  parent: SessionId,
  call: CallId
) {
  const launchedFor = yield* ports.origins
    .takeOrigin(call)
    .pipe(
      beforeHookDeadline(`the origin of ${call}`),
      pastHookDeadline(
        undefined,
        "the result is recorded without its launch's origin"
      )
    );

  const found = yield* ports.routing
    .hinted(parent)
    .pipe(pastHookDeadline(undefined, "the result may remain unrecorded"));

  return { found, launchedFor };
});

const bindReturnedChild =
  (ports: LaunchPorts, seal: SealId, call: CallId) =>
  (child: SessionId | undefined) =>
    Effect.all(
      [
        child ? ports.routing.hintSession(child, seal) : Effect.void,
        ports.origins.takeOrigin(call),
      ],
      { concurrency: 1, discard: true }
    );

const recordReturn = Effect.fnUntraced(function* recordReturn(
  ports: LaunchPorts,
  findSeal: Records["Service"]["find"],
  ev: ToolHooks["execute.after"]
) {
  const { errored, result } = callResult(ev);

  const returnMetadata = Option.getOrElse(
    decodeChildMeta(result?.metadata?.["metadata"] ?? result?.metadata),
    () => ({ sessionID: undefined, status: undefined })
  );

  const { found: seal, launchedFor } = yield* locateReturn(
    ports,
    ev.sessionID,
    ev.id
  );

  if (!seal || (launchedFor && launchedFor !== seal.id)) {
    return yield* stopUnowned(
      ports.routing,
      findSeal,
      ev.id,
      launchedFor,
      returnMetadata.sessionID
    );
  }

  const content = yield* encodeReturnedContent(result?.content ?? "").pipe(
    orWarn("could not serialize the subagent result", "")
  );

  const outcome = subagentOutcome(
    errored,
    returnMetadata.status,
    content ?? ""
  );

  const endedAt = yield* DateTime.now;

  const recorded = yield* hookWrite(
    ports,
    seal.id,
    `could not record subagent result in ${seal.id}`,
    ({ seal: s }) =>
      Effect.sync(() => {
        const settled = returned(
          s,
          ev.id,
          returnMetadata.sessionID,
          outcome,
          endedAt,
          errored
        );

        return { out: settled.child, seal: settled.seal };
      }),
    (child) => bindReturnedChild(ports, seal.id, ev.id)(child)
  );

  yield* awaitPostedWrite(recorded.afterHandled);

  return yield* Effect.undefined;
});

export const registerLaunches = Effect.fnUntraced(function* registerLaunches() {
  const host = yield* Host;
  const ports = yield* launchPorts;
  const { find } = yield* Records;
  const { hook, refusableHook } = yield* bindHostAdapter<never>();

  yield* host.tool.hook(
    "execute.before",
    refusableHook("executeBefore", function* onExecuteBefore(ev) {
      yield* isSubagentTool(ev.tool)
        ? recordLaunch(ports, ev)
        : resumeOnToolCall(ports, find, ev);
    })
  );

  yield* host.tool.hook(
    "execute.after",
    hook("executeAfter", function* onExecuteAfter(ev) {
      if (isSubagentTool(ev.tool)) {
        yield* recordReturn(ports, find, ev);
      }
    })
  );
});
