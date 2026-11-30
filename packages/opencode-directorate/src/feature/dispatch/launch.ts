// Launching: the subagent tool's hooks. A launch is registered before the child runs, so a fast child is never missed,
// and the subagent's result settles it even if session.created was missed.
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
  bindHostAdapter,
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
import {
  dispatchableNamed,
  DispatchableIdSchema,
  Seat as SeatAgent,
} from "../agents/agent.ts";
import { answered, hookWrite } from "./events.ts";
import {
  Dispatch,
  followUpPrompt,
  isLaunching,
  launchTitle,
  openSeat,
  seatName,
} from "./lifecycle.ts";
import { launched, resumed, returned } from "./settlement.ts";

/** An Auditor, Seat, or Compliance launch, as the subagent tool's input; with a sessionID it continues an existing child. */
const decodeAssignment = Schema.decodeUnknownOption(
  Schema.Struct({
    agent: DispatchableIdSchema,
    description: Schema.optional(Schema.String),
    model: Schema.optional(Schema.String),
    prompt: Schema.optional(Schema.String),
    sessionID: Schema.optional(SessionIdSchema),
  })
);

/**
 * How a launch hook's wait for its registration was decided, once, by whichever came first: the registration took a
 * seat while the hook waited, or the hook went on without it (past HOOK_DEADLINE).
 */
const HookWaitSchema = Schema.Literals(["taken", "abandoned"]);

/** What the subagent tool reports about the child it ran. */
const decodeChildMeta = Schema.decodeUnknownOption(
  Schema.Struct({
    sessionID: Schema.optional(SessionIdSchema),
    status: Schema.optional(Schema.String),
  })
);

/** How the subagent tool's metadata names its child's end. */
const ChildStatusSchema = Schema.Literals(["completed", "failed"]);

const reportsCompleted = Schema.is(ChildStatusSchema.pick(["completed"]));

const reportsFailed = Schema.is(ChildStatusSchema.pick(["failed"]));

/** The subagent call's result when it completed, and whether it errored instead. */
const callResult = Match.type<ToolHooks["execute.after"]>().pipe(
  Match.discriminatorsExhaustive("status")({
    completed: (ev) => ({ errored: false, result: ev.result }),
    error: () => ({ errored: true, result: undefined }),
  })
);

/** How the subagent tool says its child ended: an error, then a completion, then a failure; otherwise it still runs. */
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

/**
 * The subagent tool's hooks. A launch the seal saved is recorded with Sessions until the subagent tool returns: a report
 * can close the seal before the launch links to its child session, and the late child is stopped, not left running
 * unowned.
 */
export const registerLaunches = Effect.fnUntraced(function* registerLaunches() {
  const host = yield* Host;
  const sessions = yield* Sessions;
  const store = yield* Records;
  const { hook } = yield* bindHostAdapter<never>();

  // ---------- Auditors, Seats, and Compliance ----------
  // Launching: registered before the child runs, so a fast child is never missed. A completed child calling tools again
  // is running again; check before locking, since most calls change nothing.
  yield* host.tool.hook(
    "execute.before",
    hook("executeBefore", function* onExecuteBefore(ev) {
      if (!isSubagentTool(ev.tool)) {
        const id = yield* sessions.boundTo(ev.sessionID);

        if (!id || !dispatchableNamed(ev.agent)) {
          return;
        }

        // Read from the local disk within the hook's deadline; past it, the child's next tool call marks it running.
        const seal = yield* store
          .find(id)
          .pipe(
            beforeHookDeadline(`the seal ${id}`),
            pastHookDeadline(undefined, "its next tool call marks it running")
          );

        if (!seal || !resumed(seal, ev.sessionID)) {
          return;
        }

        // The host waits at most HOOK_DEADLINE; a write still queued then commits in its turn.
        const marked = yield* hookWrite(
          sessions,
          id,
          `could not mark ${ev.sessionID} running in ${id}`,
          ({ seal: s }) =>
            Effect.succeed({ out: undefined, seal: resumed(s, ev.sessionID) })
        );

        yield* answered(marked.afterHandled);

        return;
      }

      const assignment = Option.getOrUndefined(decodeAssignment(ev.input));

      if (!assignment) {
        return;
      }

      // No review found, or none within the hook's deadline: the launch goes as the host sent it, and its child is linked
      // to the review from the host's events and records.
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

      // Assign seats in the review's actor so parallel launches take different models. Only a launch the seal saved is
      // registered (its origin recorded) and sent on. The host waits at most HOOK_DEADLINE: a registration still queued
      // then (behind a long refresh or filing) commits in its turn, recorded as the child will run, with the input the
      // host already sent: no seat model is assigned to it. Whichever comes first, the transition taking the seat or the
      // hook giving up, decides.
      const registration = ({ seal: s }: DoorReview) =>
        Effect.gen(function* register() {
          const waited = yield* Deferred.succeed(
            decided,
            HookWaitSchema.make("taken")
          );

          // A follow-up continues a child session: a new run of it, keeping the seat it was launched for.
          const prior = assignment.sessionID
            ? s.children.findLast((c) => c.session === assignment.sessionID)
            : undefined;

          if (assignment.sessionID) {
            const followUp = new Dispatch({
              agent: assignment.agent,
              call: ev.id,
              description: assignment.description ?? prior?.description,
              followUp: {},
              model: assignment.model ?? prior?.model,
              prompt: assignment.prompt ?? "",
              session: assignment.sessionID,
              startedAt,
              status: "launching",
            });

            return { out: followUp, seal: launched(s, followUp) };
          }

          const model =
            waited && SeatAgent.is(assignment.agent) && !assignment.model
              ? openSeat(s)
              : undefined;

          const fresh = new Dispatch({
            agent: assignment.agent,
            call: ev.id,
            description: model
              ? `${assignment.description ?? SeatAgent.title} · ${seatName(model)}`
              : assignment.description,
            model: model ?? assignment.model,
            prompt: assignment.prompt ?? "",
            startedAt,
            status: "launching",
          });

          return { out: fresh, seal: launched(s, fresh) };
        });

      // Only a launch the seal saved is recorded as the review's own, once it is.
      const { afterHandled: write } = yield* hookWrite(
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
                // Gave up first: the input goes titled as the registration still queued will record it, with no seat
                // model, so the child links to it when it appears. Taken first: the seat is committing; it is waited for.
                Effect.flatMap((gaveUp) =>
                  gaveUp
                    ? Effect.succeedSome(
                        new Dispatch({
                          agent: assignment.agent,
                          call: ev.id,
                          description: assignment.description,
                          ...(assignment.sessionID && {
                            followUp: {},
                            session: assignment.sessionID,
                          }),
                          model: assignment.model,
                          prompt: assignment.prompt ?? "",
                          startedAt,
                          status: "launching",
                        })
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

  /** A launch of a seal reported before the launch ran: stop the child it started, which no review owns now. */
  const stopUnowned = Effect.fn("Directorate.stopUnowned")(
    function* stopUnowned(
      call: CallId,
      sealId: SealId | undefined,
      session: SessionId | undefined
    ) {
      // Read from the local disk within the hook's deadline; past it, the child is not stopped here.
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

  // The subagent result is authoritative even if session.created was missed (a plugin reload mid-launch).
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

      // Found without bringing any review up or claiming it: a review another activation holds keeps its writer. Past the
      // hook's deadline, the result is recorded against the session's review without the launched-for check.
      const launchedFor = yield* sessions
        .takeOrigin(ev.id)
        .pipe(
          beforeHookDeadline(`the origin of ${ev.id}`),
          pastHookDeadline(
            undefined,
            "the result is recorded without its launch's origin"
          )
        );

      // The session's review not found within the hook's deadline: the review the call was launched for settles it from
      // the host's record.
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

      // Launched for a review that is no longer this session's, even if the Liaison has sealed another since.
      if (!seal || (launchedFor && launchedFor !== seal.id)) {
        return yield* stopUnowned(ev.id, launchedFor, meta.sessionID);
      }

      const text = JSON.stringify(result?.content ?? "");

      const outcome = subagentOutcome(errored, meta.status, text);

      const endedAt = yield* DateTime.now;

      // The child session the saved result names, if any; none for a call that is no run of this review, or a launch
      // the subagent tool rejected before it ran.
      // The host waits at most HOOK_DEADLINE; a result still queued then is recorded in its turn, and one that cannot
      // be recorded leaves the run to the review's reconciliation from the host's record.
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
        // The review recorded the result here, so it runs here now: the call's origin goes from its actor.
        (child) =>
          Effect.all(
            [
              child ? sessions.bind(child, seal.id) : Effect.void,
              sessions.takeOrigin(ev.id),
            ],
            { discard: true }
          )
      );

      yield* answered(recorded.afterHandled);
    })
  );
});
