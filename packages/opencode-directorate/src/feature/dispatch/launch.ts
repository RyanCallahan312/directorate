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
  adapter,
  beforeHookDeadline,
  Host,
  isSubagentTool,
  pastHookDeadline,
} from "../../platform/platform.ts";
import { Records } from "../../records/records.ts";
import type { Seal } from "../../seal/record.ts";
import type { SealId } from "../../seal/seal-id.ts";
import { Sessions } from "../../seal/seal.ts";
import type { DoorReview } from "../../seal/seal.ts";
import { dispatchableNamed } from "../agents/agent.ts";
import {
  decodeAssignment,
  registeredRun,
  unassignedRun,
} from "./assignment.ts";
import { followUpPrompt, isLaunching, launchTitle } from "./lifecycle.ts";
import { answered, hookWrite } from "./post.ts";
import { launched, resumed, returned } from "./settlement.ts";

const HookWaitSchema = Schema.Literals(["taken", "abandoned"]);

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

export const registerLaunches = Effect.fnUntraced(function* registerLaunches() {
  const host = yield* Host;
  const sessions = yield* Sessions;
  const store = yield* Records;
  const { hook } = yield* adapter<never>();

  yield* host.tool.hook(
    "execute.before",
    hook("executeBefore", function* onExecuteBefore(ev) {
      if (!isSubagentTool(ev.tool)) {
        const id = yield* sessions.boundTo(ev.sessionID);

        if (!id || !dispatchableNamed(ev.agent)) {
          return;
        }

        const seal = yield* store
          .find(id)
          .pipe(
            beforeHookDeadline(`the seal ${id}`),
            pastHookDeadline(undefined, "its next tool call marks it running")
          );

        if (!seal || !resumed(seal, ev.sessionID)) {
          return;
        }

        const marked = yield* hookWrite(
          sessions,
          id,
          `could not mark ${ev.sessionID} running in ${id}`,
          ({ seal: s }) =>
            Effect.succeed({ out: undefined, seal: resumed(s, ev.sessionID) })
        );

        yield* answered(marked.settled);

        return;
      }

      const assignment = Option.getOrUndefined(decodeAssignment(ev.input));

      if (!assignment) {
        return;
      }

      const seal = yield* sessions
        .hinted(ev.sessionID)
        .pipe(
          pastHookDeadline(undefined, "the launch goes as the host sent it")
        );

      if (!seal) {
        return;
      }

      const startedAt = yield* DateTime.now;
      const decided = yield* Deferred.make<typeof HookWaitSchema.Type>();

      const registration = ({ seal: s }: DoorReview) =>
        Effect.gen(function* register() {
          const waited = yield* Deferred.succeed(
            decided,
            HookWaitSchema.make("taken")
          );

          const launch = registeredRun(assignment, ev.id, startedAt, s, waited);

          return { out: launch, seal: launched(s, launch) };
        });

      const { settled: write } = yield* hookWrite(
        sessions,
        seal.id,
        `could not register ${assignment.agent} in ${seal.id}`,
        registration,
        (saved) =>
          saved ? sessions.launch(ev.id, seal.id, ev.sessionID) : Effect.void
      );

      const launch = yield* answered(write).pipe(
        Effect.flatMap(
          Option.match({
            onNone: () =>
              Deferred.succeed(decided, HookWaitSchema.make("abandoned")).pipe(
                Effect.flatMap((gaveUp) =>
                  gaveUp
                    ? Effect.succeedSome(
                        unassignedRun(assignment, ev.id, startedAt)
                      )
                    : answered(write)
                )
              ),
            onSome: (saved) => Effect.succeedSome(saved),
          })
        ),
        Effect.map(Option.getOrUndefined)
      );

      if (launch && Predicate.isObject(ev.input)) {
        ev.input = launch.followUp
          ? { ...ev.input, prompt: followUpPrompt(launch) }
          : {
              ...ev.input,
              description: launchTitle(launch),
              ...(launch.model && { model: launch.model }),
            };
      }
    })
  );

  const stopUnowned = Effect.fn("Directorate.stopUnowned")(
    function* stopUnowned(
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
        yield* sessions
          .interrupt(child)
          .pipe(
            beforeHookDeadline(`stopping ${child}`),
            pastHookDeadline(
              undefined,
              "the host may still stop it, or the review's reconciliation does"
            )
          );
      }
    }
  );

  yield* host.tool.hook(
    "execute.after",
    hook("executeAfter", function* onExecuteAfter(ev) {
      if (!isSubagentTool(ev.tool)) {
        return;
      }

      const { errored, result } = callResult(ev);

      const meta = Option.getOrElse(
        decodeChildMeta(result?.metadata?.metadata ?? result?.metadata),
        () => ({ sessionID: undefined, status: undefined })
      );

      const launchedFor = yield* sessions
        .takeOrigin(ev.id)
        .pipe(
          beforeHookDeadline(`the origin of ${ev.id}`),
          pastHookDeadline(
            undefined,
            "the result is recorded without its launch's origin"
          )
        );

      const found = yield* sessions
        .hinted(ev.sessionID)
        .pipe(
          Effect.asSome,
          pastHookDeadline(
            Option.none<Seal | undefined>(),
            "the review the call was launched for settles it from the host's record"
          )
        );

      if (Option.isNone(found)) {
        return yield* launchedFor
          ? sessions.reconcile(launchedFor)
          : Effect.void;
      }

      const seal = found.value;

      if (!seal || (launchedFor && launchedFor !== seal.id)) {
        return yield* stopUnowned(ev.id, launchedFor, meta.sessionID);
      }

      const text = JSON.stringify(result?.content ?? "");

      const outcome = subagentOutcome(errored, meta.status, text);

      const endedAt = yield* DateTime.now;

      const recorded = yield* hookWrite(
        sessions,
        seal.id,
        `could not record subagent result in ${seal.id}`,
        ({ seal: s }) =>
          Effect.sync(() => {
            const settled = returned(
              s,
              ev.id,
              meta.sessionID,
              outcome,
              endedAt,
              errored
            );

            return { out: settled.child, seal: settled.seal };
          }),
        (child) =>
          Effect.all(
            [
              child ? sessions.bind(child, seal.id) : Effect.void,
              sessions.takeOrigin(ev.id),
            ],
            { discard: true }
          )
      );

      yield* answered(recorded.settled);
    })
  );
});
