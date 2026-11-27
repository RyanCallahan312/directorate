// Ship owns the persisted loop; the next action is decided from the review dossier, never the model's reply.
import type {
  CommandDefinition,
  CommandInvocation,
} from "@opencode/plugin/effect/command";
import type {
  SessionContext,
  SessionIdle,
} from "@opencode/plugin/effect/session";
import type { SessionInbox } from "@opencode/schema/session-inbox";
import { SessionMessage } from "@opencode/schema/session-message";
import {
  Cause,
  Clock,
  Effect,
  Function,
  Match,
  Option,
  Predicate,
  Record,
  Result,
} from "effect";
import { SecureRandom } from "effect/crypto";
import type { Digest } from "effect/crypto";

import { Liaison } from "../../feature/agents/agent.ts";
import type { SessionEvent } from "../../feature/dispatch/dispatch.ts";
import { orWarn, recover } from "../../platform/error.ts";
import type { MessageId, SessionId } from "../../platform/host-id.ts";
import {
  activity,
  foreign,
  Git,
  Host,
  idleAt,
  isIdle,
  isInterrupted,
  isRunning as isExecuting,
  isShutdown,
  isSynthetic,
  isUserStop,
  locationKey,
  keyedLockUnsafe,
  ProcessIdentity,
} from "../../platform/platform.ts";
import type { Worktree } from "../../platform/platform.ts";
import { Records } from "../../records/records.ts";
import type { Seal } from "../../seal/record.ts";
import { currentFingerprint, FreshnessUnchecked } from "../../seal/seal.ts";
import { parseRequest, reviewRequest } from "../review/request.ts";
import type { ReviewScope } from "../review/request.ts";
import { interruptedReview, shipStamp } from "../review/review.ts";
import { ShipIdSchema } from "../review/ship-link.ts";
import type { ShipId } from "../review/ship-link.ts";
import {
  assertAgent,
  cancelFirst,
  clears,
  describe,
  hasAttachments,
  isForget,
  isPause,
  isRecheck,
  isResume,
  isStatus,
  parseShipCommand,
  queued,
  refusesAttachments,
  restartAttached,
  ShipCommandRefused,
  ShipElsewhere,
  ShipStatus,
} from "./command.ts";
import type { ShipCommand } from "./command.ts";
import {
  checkpointHidesPlan,
  checkpointID,
  gone,
  held,
  HoldSchema,
  inboxKind,
  isSubagentWork,
  isUserTurn,
  messageKind,
  noticed,
  proven,
  shipMark,
  superseded,
} from "./evidence.ts";
import type { InboxKind } from "./evidence.ts";
import {
  continued,
  handOff,
  isAsk,
  isRender,
  isSubmit,
  NeedSchema,
  Traced,
  Unproven,
  Untraced,
  VerdictSchema,
  writeOf,
} from "./handoff.ts";
import type { Handoff, HandoffEvent } from "./handoff.ts";
import {
  attached,
  awaited,
  completed,
  isActive,
  isComplete,
  isFinishStep,
  isPaused,
  isReviewStep,
  isRunning,
  noticeQueued,
  observed as observedChain,
  proceeding,
  rechecks,
  resumed,
  ReviewStep,
  rewound,
  started,
  stopped,
} from "./state.ts";
import type { Plan, ShipState } from "./state.ts";
import { decideShip, ShipDecisionSchema, shipKickoff } from "./step.ts";
import { shipStorage } from "./storage.ts";

const isProceed = ShipDecisionSchema.isAnyOf(["Proceed"]);

const causeMessage = (cause: Cause.Cause<unknown>) =>
  Cause.prettyErrors(cause)[0]?.message ?? Cause.pretty(cause);

// Plugin instances share the host's storage, so they share this per-session lock too: it outlives any one instance.
const guards = keyedLockUnsafe();

const guarded = guards.withLock;

const MARKER =
  "Directorate Ship continuation marker. It does not request any action on its own.";

export const registerShip = Effect.fn("Ship.register")(
  function* registerShip() {
    const host = yield* Host;
    const git = yield* Git;
    const store = yield* Records;
    const stampShip = yield* shipStamp;
    const services = yield* Effect.context<Git | Worktree | Digest.Digest>();
    const random = yield* SecureRandom.SecureRandom;
    const uuid = random.uuidV4();
    const boot = yield* Effect.cached(uuid);
    const identity = yield* ProcessIdentity;
    const { pid } = identity;

    const foreignOwner = (owner: number) =>
      foreign(owner).pipe(Effect.provideService(ProcessIdentity, identity));

    const { drop, location, pause, read, scan, write } = shipStorage(
      host,
      foreignOwner
    );

    // What each queued input is, by session and inbox ID, until it settles or its session is deleted. A reload forgets
    // these; the message itself is read then.
    const kinds = new Map<SessionId, Map<MessageId, InboxKind>>();

    /** The kind recorded for the session's input `id`, forgetting it. */
    const takeKind = (sessionID: SessionId, id: MessageId) => {
      const known = kinds.get(sessionID);
      const kind = known?.get(id);
      known?.delete(id);

      if (known?.size === 0) {
        kinds.delete(sessionID);
      }

      return kind;
    };

    const checkWorktree = Effect.fnUntraced(function* checkWorktree(
      sessionID: SessionId,
      seal: Seal
    ) {
      const parent = yield* host.session.get({ sessionID });
      yield* assertAgent(parent.agent);

      if ((yield* git.root(parent.location.directory)) !== seal.repo) {
        return yield* new ShipElsewhere({
          message: `Seal ${seal.id} is for a different Git worktree than this session.`,
        });
      }
    });

    /** Bind at creation. The kickoff's ship id distinguishes its review from other children of the same parent. */
    const sealed = Effect.fn("Ship.sealed")(function* sealed(
      seal: Seal,
      shipID?: ShipId,
      scope?: ReviewScope
    ) {
      if (
        !Liaison.is(seal.owner) ||
        !seal.ownerSession ||
        (!shipID && !seal.recheckOf)
      ) {
        return;
      }

      const { parentID } = yield* host.session.get({
        sessionID: seal.ownerSession,
      });

      if (!parentID) {
        return;
      }

      yield* guarded(
        parentID,
        Effect.gen(function* attach() {
          const state = yield* read(parentID);

          if (!state || isComplete(state)) {
            return;
          }

          const tip = state.chain.at(-1);

          if (shipID) {
            if (shipID !== state.id || tip || !isReviewStep(state.step)) {
              return;
            }

            const request = parseRequest(state.request);

            if (
              Result.isFailure(request) ||
              (request.success.scope && scope !== request.success.scope)
            ) {
              yield* pause(
                parentID,
                state,
                "The initial ship seal did not use its requested --scope."
              );

              return;
            }
          } else if (
            !tip ||
            seal.recheckOf !== tip ||
            !(isFinishStep(state.step) || rechecks(state.step, tip))
          ) {
            return;
          }

          // The seal names its ship first, so the review stays the ship's even once this record is stopped or replaced.
          yield* stampShip(seal.id, state.id);
          yield* write(parentID, attached(state, seal.id));
        })
      );
    }, recover("could not associate seal with ship"));

    const observeChain = Effect.fn("Ship.observeChain")(function* observeChain(
      sessionID: SessionId,
      state: ShipState
    ) {
      const tip = state.chain.at(-1);

      const seal = tip ? yield* store.load(tip) : undefined;

      if (seal) {
        yield* checkWorktree(sessionID, seal);
      }

      return { chain: state.chain, seal };
    });

    const observeReview = Effect.fn("Ship.observeReview")(
      function* observeReview(seal: Seal) {
        const ledger = yield* store.loadLedger(seal.id, { required: true });
        const { fingerprint, unfetched } = yield* currentFingerprint(seal);

        if (unfetched) {
          return yield* new FreshnessUnchecked({ message: unfetched });
        }

        return { fingerprint, ledger };
      },
      Effect.provideContext(services)
    );

    const history = (sessionID: SessionId) =>
      host.session.context({ sessionID }).pipe(Effect.orElseSucceed(() => []));

    // OpenCode promotes input before assembling each request. Never put actionable instructions in the inbox itself.
    const marker = (sessionID: SessionId, state: ShipState, id: MessageId) =>
      host.session.synthetic({
        description: `Directorate ship: ${state.reason}`,
        id,
        metadata: shipMark(state.id),
        sessionID,
        text: MARKER,
      });

    /** This plugin instance's run, as the handoff sees it. */
    const run = boot.pipe(Effect.map((current) => ({ boot: current, pid })));

    /** The handoff for the stored `state` once it has taken `event`. */
    const rehydrate = (state: ShipState, event: HandoffEvent) =>
      run.pipe(Effect.map((current) => handOff(state, current, event)));

    const persist = (sessionID: SessionId, state: ShipState | undefined) =>
      state ? write(sessionID, state) : Effect.void;

    /** Stores what the handoff decided to write, for a verdict that asks nothing more. */
    const settleWith = (sessionID: SessionId, handoff: Handoff) =>
      persist(sessionID, writeOf(handoff));

    /** Submits the next input with its exact intent stored first; a failed send stops the ship as the handoff decides. */
    const admit = Effect.fn("Ship.admit")(function* admit(
      sessionID: SessionId,
      state: ShipState,
      text: string,
      input?: CommandInvocation
    ) {
      const messages = input ? [] : yield* history(sessionID);
      const id = SessionMessage.ID.create();

      const handoff = yield* rehydrate(state, {
        attachments: input ? hasAttachments(input.prompt) : false,
        checkpoint: checkpointID(messages),
        id,
        manual: input !== undefined,
        superseded: superseded(messages, state.id, state.origin),
        text,
        type: "admit",
      });

      const { verdict } = handoff.context;

      if (!isSubmit(verdict)) {
        return yield* settleWith(sessionID, handoff);
      }

      const { intent, submitted } = verdict;

      /** Stores what the handoff decides when a stage of the submission fails, as `failed` describes it. */
      const failedWith =
        (failed: (cause: Cause.Cause<unknown>) => HandoffEvent) =>
        (cause: Cause.Cause<unknown>) =>
          persist(sessionID, writeOf(continued(handoff, failed(cause)))).pipe(
            recover("could not persist ship pause after prompt failure")
          );

      /**
       * Persists `intent`, sends, then persists `submitted`. Only the send may be interrupted, so a failure names the
       * stage it stopped in: before the host was called, while it admitted the input, or after it accepted it.
       */
      const commit = <E>(send: Effect.Effect<unknown, E>) =>
        Effect.uninterruptibleMask((restore) =>
          write(sessionID, intent).pipe(
            Effect.onError(
              failedWith((cause) => ({
                message: causeMessage(cause),
                type: "unsent",
              }))
            ),
            Effect.andThen(
              restore(send).pipe(
                Effect.onError(
                  failedWith((cause) => ({
                    message: causeMessage(cause),
                    type: "refused",
                    // Typed admission failures precede host enqueue. A defect or interruption may have left it queued.
                    uncertain:
                      Cause.hasDies(cause) || Cause.hasInterrupts(cause),
                  }))
                )
              )
            ),
            Effect.andThen(
              write(sessionID, submitted).pipe(
                Effect.onError(failedWith(() => ({ type: "unacknowledged" })))
              )
            )
          )
        );

      if (!input) {
        // A reload must not interrupt automatic admission between enqueue and its checkpoint; a crash there leaves the
        // intent so recovery can confirm delivery or pause without reissuing it.
        return yield* commit(marker(sessionID, state, id)).pipe(
          Effect.uninterruptible
        );
      }

      yield* commit(
        host.session.prompt({
          ...input.prompt,
          delivery: input.delivery,
          id,
          metadata: shipMark(state.id),
          sessionID,
          text,
        })
      );
    });

    /** The next step for this state, from the seal and the tree as they are now. */
    const decide = Effect.fnUntraced(function* decide(
      sessionID: SessionId,
      state: ShipState,
      manual = false
    ) {
      const observed = yield* observeChain(sessionID, state).pipe(
        Effect.map(({ chain, seal }) => ({ chain, error: undefined, seal })),
        Effect.catch((error) =>
          Effect.succeed({
            chain: state.chain,
            error: causeMessage(Cause.fail(error)),
            seal: undefined,
          })
        )
      );

      const { chain, seal } = observed;

      const current = observedChain(state, chain, manual);

      const review = seal?.reportedAt
        ? yield* observeReview(seal).pipe(
            Effect.catch((error) =>
              Effect.succeed({ error: causeMessage(Cause.fail(error)) })
            )
          )
        : {};

      const decision = decideShip(current, {
        error: observed.error,
        ...review,
        reviews: chain.length,
        seal,
      });

      return { current, decision };
    });

    const advance = Effect.fn("Ship.advance")(function* advance(
      sessionID: SessionId,
      state: ShipState,
      input?: CommandInvocation
    ) {
      if (
        locationKey((yield* host.session.get({ sessionID })).location) !==
        location
      ) {
        return yield* settleWith(
          sessionID,
          yield* rehydrate(state, { type: "moved" })
        );
      }

      const { current, decision } = yield* decide(
        sessionID,
        state,
        input !== undefined
      );

      const next = ShipDecisionSchema.match(decision, {
        Conclude: ({ reason }) => completed(current, reason),
        Pause: ({ reason, text }) => stopped(current, reason, text),
        Proceed: ({ reason, step }) => proceeding(current, reason, step),
      });

      if (isActive(next)) {
        return yield* admit(sessionID, next, decision.text, input);
      }

      yield* write(sessionID, next);

      if (input) {
        return yield* new ShipStatus({
          message: `${describe(next)}\nNo continuation was sent.`,
        });
      }
    });

    /** Whether the step this plan was made for is still the step the seal and tree call for. */
    const stillPlanned = Effect.fnUntraced(function* stillPlanned(
      sessionID: SessionId,
      state: ShipState,
      plan: Plan
    ) {
      const { decision } = yield* decide(sessionID, rewound(state));

      return isProceed(decision) && decision.text === plan.text;
    });

    /** What the next step still waits on: an awaited subagent's notice, or the unreported review's Liaison. */
    const blocker = Effect.fnUntraced(function* blocker(
      state: ShipState,
      after: readonly SessionMessage.Info[]
    ) {
      const awaiting = state.awaiting ?? {};
      const tip = state.chain.at(-1);

      // A pruned or damaged seal is the next decision's error to report.
      const seal = tip
        ? yield* store
            .load(tip)
            .pipe(Effect.orElseSucceed(Function.constUndefined))
        : undefined;

      const owner = seal && !seal.reportedAt ? seal.ownerSession : undefined;

      if (owner && seal?.halted) {
        return HoldSchema.make("interrupted");
      }

      const notified = new Set(
        after.map((message) => noticed(message, awaiting))
      );

      const now = yield* Clock.currentTimeMillis;

      for (const child of new Set([
        ...Record.keys(awaiting),
        ...(owner ? [owner] : []),
      ])) {
        const unnoticed = child in awaiting && !notified.has(child);

        const info = yield* host.session
          .get({ sessionID: child })
          .pipe(Effect.option);

        if (Option.isNone(info)) {
          const blocked = gone(child === owner, unnoticed);

          if (blocked) {
            return blocked;
          }

          continue;
        }

        const act = yield* activity(host, info.value);
        const blocked = held(act, now, unnoticed);

        if (
          child === owner &&
          seal &&
          !isExecuting(act.state) &&
          (isInterrupted(act.session.outcome) ||
            interruptedReview(
              seal,
              yield* host.session.context({ sessionID: act.session.id })
            ))
        ) {
          return HoldSchema.make("interrupted");
        }

        if (blocked) {
          return blocked;
        }
      }
    });

    /** An item may have been queued before this instance existed. Inspect its exact ID only for its type, not its outcome. */
    const classify = Effect.fnUntraced(function* classify(
      sessionID: SessionId,
      id: MessageId
    ) {
      const message = (yield* history(sessionID)).find(
        (entry) => entry.id === id
      );

      return message && messageKind(message);
    });

    /** The evidence the handoff asks for, read from the host's records, as the event that hands it back. */
    const gather = (
      sessionID: SessionId,
      ship: ShipState,
      need: typeof NeedSchema.Type,
      records: Effect.Effect<
        readonly SessionMessage.Info[],
        Effect.Error<ReturnType<typeof host.session.context>>
      >
    ) =>
      NeedSchema.match(need, {
        Admission: () =>
          records.pipe(
            Effect.map(
              (messages) =>
                ({
                  seen: messages.some(
                    (message) => message.id === ship.inbox?.id
                  ),
                  superseded:
                    ship.plan &&
                    superseded(messages, ship.id, ship.plan.origin),
                  type: "admission",
                }) satisfies HandoffEvent
            )
          ),
        Blockers: ({ origin }) =>
          Effect.gen(function* blocked() {
            const messages = yield* records;

            const after = messages.slice(
              messages.findIndex((message) => message.id === origin) + 1
            );

            return {
              hold: yield* blocker(ship, after),
              type: "blocked",
            } satisfies HandoffEvent;
          }),
        Checkpoint: ({ plan }) =>
          history(sessionID).pipe(
            Effect.map(
              (stored) =>
                ({
                  hidden: checkpointHidesPlan(stored, plan),
                  type: "checkpoint",
                }) satisfies HandoffEvent
            )
          ),
        HostSession: () =>
          Effect.gen(function* settledSession() {
            const session = yield* host.session.get({ sessionID });
            const elsewhere = locationKey(session.location) !== location;

            const act =
              elsewhere || session.time.archived || session.revert
                ? undefined
                : yield* activity(host, session);

            return {
              idle: act !== undefined && isIdle(act.state),
              relocated: elsewhere,
              settledAt: act && Option.getOrUndefined(idleAt(act)),
              type: "session",
            } satisfies HandoffEvent;
          }),
        Kinds: ({ id }) =>
          classify(sessionID, id).pipe(
            Effect.map(
              (kind) => ({ kind, type: "classified" }) satisfies HandoffEvent
            )
          ),
        Promotion: ({ plan }) =>
          history(sessionID).pipe(
            Effect.map(
              (stored) =>
                ({
                  hidden: checkpointHidesPlan(stored, plan),
                  promoted: stored.some(
                    (message) => message.id === plan.id && isSynthetic(message)
                  ),
                  superseded: superseded(stored, ship.id, plan.origin, plan.id),
                  type: "promotion",
                }) satisfies HandoffEvent
            )
          ),
        Proof: ({ failed }) =>
          records.pipe(
            Effect.map((messages) => {
              const proof = proven(ship, messages, failed);

              if (!proof) {
                return {
                  proof: Unproven.make({}),
                  type: "proof",
                } satisfies HandoffEvent;
              }

              return {
                proof: Result.isFailure(proof)
                  ? Untraced.make({ reason: proof.failure })
                  : Traced.make({
                      origin: proof.success.origin,
                      reason: proof.success.reason,
                    }),
                type: "proof",
              } satisfies HandoffEvent;
            })
          ),
        Replan: ({ plan }) =>
          stillPlanned(sessionID, ship, plan).pipe(
            Effect.map(
              (still) => ({ still, type: "replanned" }) satisfies HandoffEvent
            )
          ),
      });

    /** Hands the stored `state` `event`, then the evidence it asks for, until it decides. */
    const decideHandoff = Effect.fnUntraced(function* decideHandoff(
      sessionID: SessionId,
      state: ShipState,
      event: HandoffEvent
    ) {
      // A reconciliation reads the session's history once, however many questions it answers from it.
      const records = yield* Effect.cached(host.session.context({ sessionID }));
      let handoff = yield* rehydrate(state, event);
      let step = handoff.context.verdict;

      while (isAsk(step)) {
        yield* persist(sessionID, step.write);

        const next = continued(
          handoff,
          yield* gather(sessionID, handoff.context.ship, step.need, records)
        );

        if (!next) {
          return yield* Effect.die(
            `The ship handoff did not take the evidence it asked for in ${sessionID}.`
          );
        }

        handoff = next;
        step = handoff.context.verdict;
      }

      return step;
    });

    /** Carries out what the handoff decided; `reconcile` runs a reconciliation it delegates. */
    const carryOut = <E>(
      sessionID: SessionId,
      verdict: typeof VerdictSchema.Type,
      reconcile: (failed?: string) => Effect.Effect<void, E>
    ) =>
      VerdictSchema.match(verdict, {
        Advance: ({ from, pausesOnDefect }) =>
          pausesOnDefect
            ? advance(sessionID, from).pipe(
                Effect.catchCauseIf(Cause.hasDies, (cause) =>
                  read(sessionID).pipe(
                    Effect.flatMap((current) =>
                      current
                        ? rehydrate(current, {
                            message: causeMessage(cause),
                            type: "faulted",
                          }).pipe(
                            Effect.flatMap((handoff) =>
                              settleWith(sessionID, handoff)
                            )
                          )
                        : Effect.void
                    )
                  )
                )
              )
            : advance(sessionID, from),
        Reconcile: ({ failed }) => reconcile(failed),
        Render: ({ write: next }) => persist(sessionID, next),
        Settle: ({ write: next }) => persist(sessionID, next),
        // Only an admission submits, and it sends the input itself.
        Submit: () =>
          Effect.die(
            `The ship handoff submitted outside an admission in ${sessionID}.`
          ),
      });

    /** A running ship, under its lock: the host's record decides what a prior instance or a missed callback left. */
    const recoverOne = (sessionID: SessionId, failed?: string) =>
      store.withShipLock(
        sessionID,
        Effect.gen(function* claim() {
          const state = yield* read(sessionID);

          if (state) {
            yield* carryOut(
              sessionID,
              yield* decideHandoff(sessionID, state, {
                at: yield* Clock.currentTimeMillis,
                failed,
                type: "reconcile",
              }),
              // Only a live terminal event hands a ship to reconciliation; reconciling never hands it on.
              () =>
                Effect.die(
                  `The ship handoff delegated a reconciliation in ${sessionID}.`
                )
            );
          }
        })
      );

    /** Hands the stored `state` `event`, carries out what the handoff decides, and returns that verdict. */
    const handled = Effect.fnUntraced(function* handled(
      sessionID: SessionId,
      state: ShipState,
      event: HandoffEvent
    ) {
      const verdict = yield* decideHandoff(sessionID, state, event);

      yield* carryOut(sessionID, verdict, (failed) =>
        recoverOne(sessionID, failed)
      );

      return verdict;
    });

    // The synthetic admission only wakes the runner; it does not wait for a model request.
    const renderPlan = ({ sessionID, messages }: SessionContext) =>
      guarded(
        sessionID,
        Effect.gen(function* gateContinuation() {
          const state = yield* read(sessionID);

          if (!state) {
            return;
          }

          const { plan } = state;

          const index = messages.findIndex(
            (message) => message.id === plan?.id
          );

          const entry = messages[index];

          const verdict = yield* handled(sessionID, state, {
            listed: index !== -1,
            originFirst:
              index !== -1 &&
              messages
                .slice(0, index)
                .some((message) => message.id === plan?.origin),
            type: "render",
            userTurn: isUserTurn(entry),
          });

          if (isRender(verdict) && isUserTurn(entry)) {
            messages[index] = {
              ...entry,
              content: [{ text: verdict.text, type: "text" }],
            };
          }
        })
      ).pipe(recover("could not render ship continuation"));

    const resume = Effect.fn("Ship.resume")(function* resume(
      input: CommandInvocation,
      state: ShipState | undefined
    ) {
      if (!state || !isPaused(state)) {
        return yield* new ShipCommandRefused({
          message: "No paused Directorate ship to resume.",
        });
      }

      if (state.location !== location) {
        return yield* new ShipElsewhere({
          message:
            "This ship belongs to its original OpenCode location. Start a new ship here instead.",
        });
      }

      if (state.needsAttachments) {
        return yield* new ShipCommandRefused({ message: restartAttached });
      }

      return yield* advance(
        input.sessionID,
        resumed(state, { boot: yield* boot, location, pid }),
        input
      );
    });

    /** Before a command acts on this location's ship: an input it still names as queued may have been delivered unseen. */
    const inquire = Effect.fnUntraced(function* inquire(
      sessionID: SessionId,
      state: ShipState | undefined
    ) {
      if (!state || state.location !== location) {
        return state;
      }

      const verdict = yield* decideHandoff(sessionID, state, {
        at: yield* Clock.currentTimeMillis,
        type: "inquire",
      }).pipe(orWarn("could not check the ship's queued input"));

      if (!verdict) {
        return state;
      }

      yield* carryOut(
        sessionID,
        verdict,
        // The command holds the ship's lock; an inquiry never hands the ship to reconciliation.
        () =>
          Effect.die(
            `The ship handoff delegated a reconciliation in ${sessionID}.`
          )
      );

      return yield* read(sessionID, true);
    });

    const recoverShips = Effect.gen(function* recoverShips() {
      let after: string | undefined;

      do {
        const page = yield* scan(after);

        for (const { sessionID, snapshot } of page.ships) {
          // Settled records, other locations', and another live server's need no lock; one that changes is seen by the
          // next sweep. This instance's own are reconciled too, for the callbacks it missed.
          if (
            !isRunning(snapshot) ||
            snapshot.location !== location ||
            (yield* foreignOwner(snapshot.pid))
          ) {
            continue;
          }

          yield* guarded(sessionID, recoverOne(sessionID)).pipe(
            recover(`could not recover ship in ${sessionID}`)
          );
        }

        after = page.next;
      } while (after);
    });

    const clear = Effect.fnUntraced(function* clear(
      sessionID: SessionId,
      pending: string | undefined,
      command: ShipCommand
    ) {
      if (isForget(command)) {
        if (!pending || command.id !== pending) {
          return yield* new ShipCommandRefused({
            message: pending
              ? cancelFirst(pending)
              : "No undelivered ship input to forget.",
          });
        }
      } else if (pending) {
        return yield* new ShipCommandRefused({ message: cancelFirst(pending) });
      }

      yield* drop(sessionID);
    });

    // Only idle observes background work. Ordered parent inbox deliveries consume its completion notices.
    const idle = ({ sessionID, background }: SessionIdle) =>
      guarded(
        sessionID,
        Effect.gen(function* observeBackground() {
          const at = yield* Clock.currentTimeMillis;
          const state = yield* read(sessionID);

          const seen = background.flatMap((work) =>
            isSubagentWork(work) && work.sessionID === sessionID
              ? [[work.childSessionID, at] as const]
              : []
          );

          if (state && isRunning(state) && seen.length) {
            yield* write(sessionID, awaited(state, Object.fromEntries(seen)));
          }
        })
      ).pipe(recover("ship idle hook failed"));

    const assertWritable = Effect.fnUntraced(function* assertWritable(
      state: ShipState | undefined
    ) {
      if (state && isRunning(state) && (yield* foreignOwner(state.pid))) {
        return yield* new ShipElsewhere({
          message: "Another live OpenCode server is driving this ship.",
        });
      }
    });

    const execute = ({ sessionID, prompt, delivery }: CommandInvocation) =>
      guarded(
        sessionID,
        store.withShipLock(
          sessionID,
          Effect.gen(function* runCommand() {
            const raw = prompt.text;
            const command = parseShipCommand(raw);

            if (refusesAttachments(command) && hasAttachments(prompt)) {
              return yield* new ShipCommandRefused({
                message: `The ${raw.trim().toLowerCase()} command does not accept attachments. Run it without attachments.`,
              });
            }

            const stored = yield* read(sessionID, true);

            if (isStatus(command)) {
              return yield* new ShipStatus({
                message: stored
                  ? describe(stored)
                  : "No Directorate ship in this session.",
              });
            }

            yield* assertWritable(stored);

            const session = yield* host.session.get({ sessionID });

            if (locationKey(session.location) !== location) {
              return yield* new ShipElsewhere({
                message:
                  "Run this command from the session's current OpenCode location.",
              });
            }

            // Forget discards exactly the input the user names, as Ship last recorded it.
            const state = isForget(command)
              ? stored
              : yield* inquire(sessionID, stored);

            const pending = state && queued(state);

            if (clears(command)) {
              return yield* clear(sessionID, pending, command);
            }

            if (pending) {
              return yield* new ShipCommandRefused({
                message: cancelFirst(pending),
              });
            }

            if (isPause(command)) {
              if (!state || !isActive(state)) {
                return yield* new ShipCommandRefused({
                  message: "No active Directorate ship to pause.",
                });
              }

              yield* pause(sessionID, state, "Paused by the user.");

              return;
            }

            if (state && isActive(state)) {
              return yield* new ShipCommandRefused({
                message:
                  "A Directorate ship is already active in this session.",
              });
            }

            yield* assertAgent(session.agent);
            const input = { delivery, prompt, sessionID };

            if (isResume(command)) {
              return yield* resume(input, state);
            }

            if (isRecheck(command)) {
              return yield* new ShipCommandRefused({
                message:
                  "/directorate-ship starts a new review. Use /directorate-review --recheck to re-check an existing seal.",
              });
            }

            const id = ShipIdSchema.make(yield* uuid);

            const kickoff = shipKickoff(
              yield* reviewRequest(command.request, "defaults"),
              id
            );

            const now = yield* Clock.currentTimeMillis;

            const created = started({
              boot: yield* boot,
              id,
              location,
              pid,
              request: command.request,
              startedAt: now,
              step: ReviewStep.make({}),
            });

            return yield* admit(sessionID, created, kickoff, input);
          })
        )
      );

    const inboxEnqueued = (
      sessionID: SessionId,
      id: MessageId,
      item: SessionInbox.Item
    ) =>
      guarded(
        sessionID,
        Effect.gen(function* onEnqueue() {
          const state = yield* read(sessionID);

          if (!state || !isRunning(state)) {
            return;
          }

          const kind = inboxKind(item);
          kinds.set(
            sessionID,
            (kinds.get(sessionID) ?? new Map()).set(id, kind)
          );

          // A notice outlives a reload: its cancellation must still pause the ship that waits on it.
          if (Predicate.isObject(kind)) {
            yield* write(sessionID, noticeQueued(state, id, kind.child));
          }
        })
      ).pipe(recover("could not record ship inbox enqueue"));

    const inboxSettled = (
      sessionID: SessionId,
      id: MessageId,
      isDelivered: boolean,
      at: number
    ) =>
      guarded(
        sessionID,
        Effect.gen(function* onInboxSettled() {
          const state = yield* read(sessionID);

          if (state) {
            yield* handled(sessionID, state, {
              at,
              delivered: isDelivered,
              id,
              kind: takeKind(sessionID, id),
              type: "settled",
            });
          }
        })
      ).pipe(recover("could not handle ship inbox delivery"));

    const executionSettled = (
      sessionID: SessionId,
      at: number,
      reason?: string
    ) =>
      guarded(
        sessionID,
        Effect.gen(function* onTerminal() {
          const state = yield* read(sessionID);

          if (state) {
            yield* handled(sessionID, state, { at, reason, type: "terminal" });
          }
        })
      ).pipe(recover("could not settle ship session execution"));

    const remove = (sessionID: SessionId) =>
      guarded(
        sessionID,
        Effect.sync(() => kinds.delete(sessionID)).pipe(
          Effect.andThen(drop(sessionID))
        )
      ).pipe(recover("could not remove ship for deleted session"));

    const moved = (
      sessionID: SessionId,
      destination: Parameters<typeof locationKey>[0]
    ) =>
      guarded(
        sessionID,
        Effect.gen(function* onMove() {
          if (locationKey(destination) === location) {
            return;
          }

          const state = yield* read(sessionID);

          if (state) {
            yield* handled(sessionID, state, { type: "moved" });
          }
        })
      ).pipe(recover("could not pause ship after moving session"));

    /** The ship loop's share of each session event dispatch consumes, heard before the review's runs take theirs. */
    const sessionEvent = Match.type<SessionEvent>().pipe(
      Match.discriminatorsExhaustive("type")({
        "session.created": () => Effect.void,
        "session.deleted": ({ data }) => remove(data.sessionID),
        "session.execution.failed": ({ created, data }) =>
          executionSettled(
            data.sessionID,
            created,
            `The session failed: ${data.error.message}`
          ),
        "session.execution.interrupted": ({ created, data }) => {
          // OpenCode restores suspended executions and jobs after shutdown.
          if (isShutdown(data.reason)) {
            return Effect.void;
          }

          return executionSettled(
            data.sessionID,
            created,
            isUserStop(data.reason)
              ? "Interrupted by the user."
              : `The session was interrupted (${data.reason}).`
          );
        },
        "session.execution.succeeded": ({ created, data }) =>
          executionSettled(data.sessionID, created),
        "session.idle": () => Effect.void,
        "session.inbox.cancelled": ({ created, data }) =>
          inboxSettled(data.sessionID, data.inboxID, false, created),
        "session.inbox.delivered": ({ created, data }) =>
          inboxSettled(data.sessionID, data.inboxID, true, created),
        "session.inbox.enqueued": ({ data }) =>
          inboxEnqueued(data.sessionID, data.inboxID, data.item),
        "session.moved": ({ data }) => moved(data.sessionID, data.location),
      })
    );

    yield* host.session.hook("experimental.idle", idle);
    yield* host.session.hook("context", renderPlan);

    return {
      command: {
        description:
          "Review, fix, and re-check until the Directive is clean [request, --scope branch|local|repository] | status | pause | resume | stop | forget <pending-id>",
        execute,
        name: "directorate-ship",
      } satisfies CommandDefinition,
      recoverShips,
      sealed,
      sessionEvent,
    };
  }
);
