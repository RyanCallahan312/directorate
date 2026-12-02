import type { ToolHooks } from "@opencode/plugin/effect/tool";
import {
  DateTime,
  Deferred,
  Effect,
  Match,
  Option,
  Predicate,
  Schema,
} from "effect";

import { SessionIdSchema } from "../../platform/host-id.ts";
import type { CallId, SessionId } from "../../platform/host-id.ts";
import {
  beforeHookDeadline,
  bindHostAdapter,
  Host,
  isSubagentTool,
  pastHookDeadline,
} from "../../platform/platform.ts";
import { Records } from "../../records/records.ts";
import type { Seal } from "../../seal/record.ts";
import type { SealId } from "../../seal/seal-id.ts";
import {
  LaunchOrigins,
  ReviewDoor,
  ReviewReconciliation,
  SessionRouting,
} from "../../seal/seal.ts";
import { dispatchableNamed } from "../agents/agent.ts";
import {
  decodeAssignment,
  registeredRun,
  unassignedRun,
} from "./assignment.ts";
import { followUpPrompt, isLaunching, launchTitle } from "./lifecycle.ts";
import { awaitPostedWrite, hookWrite } from "./post.ts";
import { launched, resumed, returned } from "./settlement.ts";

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
  const routing = yield* SessionRouting;
  const origins = yield* LaunchOrigins;
  const { post } = yield* ReviewDoor;
  const { reconcile } = yield* ReviewReconciliation;

  return { origins, post, reconcile, routing };
});

type LaunchPorts = Effect.Success<typeof launchPorts>;

const resumeOnToolCall = Effect.fnUntraced(function* resumeOnToolCall(
  ports: LaunchPorts,
  store: Records["Service"],
  ev: ToolHooks["execute.before"]
) {
  const id = yield* ports.routing.hintedSeal(ev.sessionID);

  if (!id || !dispatchableNamed(ev.agent)) {
    return;
  }

  const recordedSeal = yield* store
    .find(id)
    .pipe(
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
    return;
  }

  const seal = yield* ports.routing
    .hinted(ev.sessionID)
    .pipe(pastHookDeadline(undefined, "the launch goes as the host sent it"));

  if (!seal) {
    return;
  }

  const startedAt = yield* DateTime.now;
  const decided = yield* Deferred.make<typeof RegistrationRaceSchema.Type>();

  const { afterHandled: write } = yield* hookWrite(
    ports,
    seal.id,
    `could not register ${assignment.agent} in ${seal.id}`,
    ({ seal: s }) =>
      Effect.gen(function* register() {
        const waited = yield* Deferred.succeed(
          decided,
          RegistrationRaceSchema.make("seatSelectionStarted")
        );

        const run = registeredRun(assignment, ev.id, startedAt, s, waited);

        return { out: run, seal: launched(s, run) };
      }),
    (saved) =>
      saved ? ports.origins.launch(ev.id, seal.id, ev.sessionID) : Effect.void
  );

  const first = yield* awaitPostedWrite(write);
  let answer = first;

  if (Option.isNone(first)) {
    const gaveUp = yield* Deferred.succeed(
      decided,
      RegistrationRaceSchema.make("hookMovedOn")
    );

    answer = gaveUp
      ? Option.some(unassignedRun(assignment, ev.id, startedAt))
      : yield* awaitPostedWrite(write);
  }

  const launch = Option.getOrUndefined(answer);

  if (launch && Predicate.isObject(ev.input)) {
    ev.input = launch.followUp
      ? { ...ev.input, prompt: followUpPrompt(launch) }
      : {
          ...ev.input,
          description: launchTitle(launch),
          ...(launch.model && { model: launch.model }),
        };
  }
});

const stopUnowned = Effect.fn("Directorate.stopUnowned")(function* stopUnowned(
  routing: SessionRouting["Service"],
  store: Records["Service"],
  call: CallId,
  sealId: SealId | undefined,
  session: SessionId | undefined
) {
  const reported = sealId
    ? yield* store
        .find(sealId)
        .pipe(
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
        pastHookDeadline(
          undefined,
          "the host may still stop it, or the review's reconciliation does"
        )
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
    .pipe(
      Effect.asSome,
      pastHookDeadline(
        Option.none<Seal | undefined>(),
        "the review the call was launched for settles it from the host's record"
      )
    );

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
      { discard: true }
    );

const recordReturn = Effect.fnUntraced(function* recordReturn(
  ports: LaunchPorts,
  store: Records["Service"],
  ev: ToolHooks["execute.after"]
) {
  const { errored, result } = callResult(ev);

  const returnMetadata = Option.getOrElse(
    decodeChildMeta(result?.metadata?.metadata ?? result?.metadata),
    () => ({ sessionID: undefined, status: undefined })
  );

  const { found, launchedFor } = yield* locateReturn(
    ports,
    ev.sessionID,
    ev.id
  );

  if (Option.isNone(found)) {
    return yield* launchedFor ? ports.reconcile(launchedFor) : Effect.void;
  }

  const seal = found.value;

  if (!seal || (launchedFor && launchedFor !== seal.id)) {
    return yield* stopUnowned(
      ports.routing,
      store,
      ev.id,
      launchedFor,
      returnMetadata.sessionID
    );
  }

  const outcome = subagentOutcome(
    errored,
    returnMetadata.status,
    JSON.stringify(result?.content ?? "")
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
});

export const registerLaunches = Effect.fnUntraced(function* registerLaunches() {
  const host = yield* Host;
  const ports = yield* launchPorts;
  const store = yield* Records;
  const { hook } = yield* bindHostAdapter<never>();

  yield* host.tool.hook(
    "execute.before",
    hook("executeBefore", function* onExecuteBefore(ev) {
      yield* isSubagentTool(ev.tool)
        ? recordLaunch(ports, ev)
        : resumeOnToolCall(ports, store, ev);
    })
  );

  yield* host.tool.hook(
    "execute.after",
    hook("executeAfter", function* onExecuteAfter(ev) {
      if (isSubagentTool(ev.tool)) {
        yield* recordReturn(ports, store, ev);
      }
    })
  );
});
