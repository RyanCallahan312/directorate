import type { SessionMessage } from "@opencode/schema/session-message";
import {
  Cause,
  Context,
  DateTime,
  Effect,
  Function,
  Layer,
  Option,
  Record,
} from "effect";
import type { Digest } from "effect/crypto";

import type { MessageId, SessionId } from "../../platform/host-id.ts";
import {
  GitCommands,
  Host,
  hostLocationKey,
  hostSessionIdleAt,
  isHostOutcomeInterrupted,
  isHostSessionIdle,
  isHostSessionRunning,
  readHostSessionActivity,
} from "../../platform/platform.ts";
import type {
  GitHistory,
  GitHub,
  GitListing,
  Worktree,
} from "../../platform/platform.ts";
import { currentEpochMillis, EpochMillis } from "../../platform/stored.ts";
import { Records } from "../../records/records.ts";
import type { Seal } from "../../seal/record.ts";
import { currentFingerprint, FreshnessUnchecked } from "../../seal/seal.ts";
import { interruptedReview } from "../review/review.ts";
import { assertAgent, causeMessage, ShipElsewhere } from "./command.ts";
import {
  checkpointHidesPlan,
  gone,
  held,
  HoldSchema,
  messageKind,
  noticed,
} from "./evidence.ts";
import { observed as observedChain, rewound } from "./state.ts";
import type { Plan, ShipState } from "./state.ts";
import { decideShip, ShipDecisionSchema } from "./step.ts";

const isProceed = ShipDecisionSchema.isAnyOf(["Proceed"]);

type FingerprintServices =
  | GitCommands
  | GitHistory
  | GitHub
  | GitListing
  | Worktree
  | Digest.Digest;

const chainReader = (
  host: Host["Service"],
  git: GitCommands["Service"],
  store: Records["Service"]
) => {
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

  return Effect.fn("Ship.observeChain")(function* observeChain(
    sessionID: SessionId,
    state: ShipState
  ) {
    const tip = state.chain.at(-1);

    const seal = tip ? yield* store.load(tip) : undefined;

    if (seal) {
      yield* checkWorktree(sessionID, seal);
    }

    return { seal };
  });
};

const reviewReader = (
  store: Records["Service"],
  services: Context.Context<FingerprintServices>
) =>
  Effect.fn("Ship.observeReview")(function* observeReview(seal: Seal) {
    const ledger = yield* store.loadLedger(seal.id, { required: true });
    const { fingerprint, unfetched } = yield* currentFingerprint(seal);

    if (unfetched) {
      return yield* new FreshnessUnchecked({ message: unfetched });
    }

    return { fingerprint, ledger };
  }, Effect.provideContext(services));

const inspectionError = (cause: Cause.Cause<unknown>) => ({
  error: causeMessage(cause),
});

const inspectWith = (
  observeChain: ReturnType<typeof chainReader>,
  observeReview: ReturnType<typeof reviewReader>
) =>
  Effect.fnUntraced(function* inspect(
    sessionID: SessionId,
    state: ShipState,
    manual: boolean
  ) {
    const tip = yield* observeChain(sessionID, state).pipe(
      Effect.catch((error) =>
        Effect.succeed({
          ...inspectionError(Cause.fail(error)),
          seal: undefined,
        })
      )
    );

    const current = observedChain(state, state.chain, manual);

    const review = tip.seal?.reportedAt
      ? yield* observeReview(tip.seal).pipe(
          Effect.catch((error) =>
            Effect.succeed(inspectionError(Cause.fail(error)))
          )
        )
      : {};

    return {
      current,
      observation: { ...tip, ...review, reviews: state.chain.length },
    };
  });

const decideFrom = (inspect: ReturnType<typeof inspectWith>) =>
  Effect.fnUntraced(function* decide(
    sessionID: SessionId,
    state: ShipState,
    manual = false
  ) {
    const { current, observation } = yield* inspect(sessionID, state, manual);

    return { current, decision: decideShip(current, observation) };
  });

const plannedBy = (decide: ReturnType<typeof decideFrom>) =>
  Effect.fnUntraced(function* stillPlanned(
    sessionID: SessionId,
    state: ShipState,
    plan: Plan
  ) {
    const { decision } = yield* decide(sessionID, rewound(state));

    return isProceed(decision) && decision.text === plan.text;
  });

const blockerOf = (host: Host["Service"], store: Records["Service"]) =>
  Effect.fnUntraced(function* blocker(
    state: ShipState,
    after: readonly SessionMessage.Info[]
  ) {
    const awaiting = state.awaiting ?? {};
    const tip = state.chain.at(-1);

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

    const now = yield* currentEpochMillis;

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

      const act = yield* readHostSessionActivity(host, info.value);
      const blocked = held(act, now, unnoticed);

      if (
        child === owner &&
        seal &&
        !isHostSessionRunning(act) &&
        (isHostOutcomeInterrupted(act.session.outcome) ||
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

const hostSessionOf = (host: Host["Service"], location: string) =>
  Effect.fnUntraced(function* hostSession(sessionID: SessionId) {
    const session = yield* host.session.get({ sessionID });
    const elsewhere = hostLocationKey(session.location) !== location;

    const act =
      elsewhere || session.time.archived || session.revert
        ? undefined
        : yield* readHostSessionActivity(host, session);

    return {
      idle: act !== undefined && isHostSessionIdle(act),
      relocated: elsewhere,
      settledAt:
        act &&
        Option.getOrUndefined(
          Option.map(hostSessionIdleAt(act), (at) =>
            EpochMillis.make(DateTime.toEpochMillis(at))
          )
        ),
    };
  });

const sessionOf =
  (host: Host["Service"], location: string) => (sessionID: SessionId) =>
    host.session.get({ sessionID }).pipe(
      Effect.map((session) => ({
        agent: session.agent,
        elsewhere: hostLocationKey(session.location) !== location,
      }))
    );

const make = Effect.gen(function* makeHostEvidence() {
  const host = yield* Host;
  const git = yield* GitCommands;
  const store = yield* Records;
  const services = yield* Effect.context<FingerprintServices>();
  const location = hostLocationKey(host.location);
  const records = (sessionID: SessionId) => host.session.context({ sessionID });

  const history = (sessionID: SessionId) =>
    records(sessionID).pipe(Effect.orElseSucceed(() => []));

  const decide = decideFrom(
    inspectWith(chainReader(host, git, store), reviewReader(store, services))
  );

  return {
    blocker: blockerOf(host, store),
    checkpoint: (sessionID: SessionId, plan: Plan) =>
      history(sessionID).pipe(
        Effect.map((stored) => checkpointHidesPlan(stored, plan))
      ),
    classify: (sessionID: SessionId, id: MessageId) =>
      history(sessionID).pipe(
        Effect.map((messages) => {
          const message = messages.find((entry) => entry.id === id);

          return message && messageKind(message);
        })
      ),
    decide,
    history,
    hostSession: hostSessionOf(host, location),
    records,
    session: sessionOf(host, location),
    stillPlanned: plannedBy(decide),
  };
});

export class ShipEvidence extends Context.Service<
  ShipEvidence,
  Effect.Success<typeof make>
>()("directorate/ShipEvidence") {
  static readonly layer = Layer.effect(ShipEvidence, make);
}
