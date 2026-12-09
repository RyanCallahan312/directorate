import {
  Context,
  Effect,
  HashMap,
  HashSet,
  Layer,
  Option,
  Ref,
  Schema,
  Semaphore,
} from "effect";

import { Auditor, SeatAgent } from "#agents/agent.ts";
import { SessionIdSchema } from "#platform/host-id.ts";
import type { SessionId } from "#platform/host-id.ts";
import {
  ForkRequest,
  IO_CONCURRENCY,
  SessionForks,
} from "#platform/platform.ts";
import { CaptureArtifacts } from "#records/records.ts";
import { briefBlock } from "#review/brief.ts";
import type { Seal } from "#seal/record.ts";
import { SealIdSchema } from "#seal/seal-id.ts";
import type { SealId } from "#seal/seal-id.ts";
import {
  ChangeMaps,
  mapSeal,
  renderChangeMap,
  riskiestHunks,
} from "#seal/seal.ts";
import type { ChangeMap } from "#seal/seal.ts";

/** How many lines of the riskiest hunks a prep snapshot carries. */
export const PREP_HUNK_LINES = 400;

/**
 * The neutral, read-only prep of one review node (a seal at one captured fingerprint): the prefix every forked
 * specialist session starts with, byte for byte.
 */
export class PrepSnapshot extends Schema.Class<
  PrepSnapshot,
  { readonly brand: unique symbol }
>("directorate/PrepSnapshot")({
  node: Schema.String,
  prefix: Schema.String,
  seal: SealIdSchema,
}) {}

/**
 * The prep prefix: the intent brief, the Change Map, and the riskiest hunks. It takes no ledger, so no candidate
 * finding can reach a fork through it (memetic isolation).
 */
export const prepPrefix = (seal: Seal, map: ChangeMap, hunks: string) =>
  [
    `<directorate-prep seal="${seal.id}">`,
    "Shared, neutral context for every specialist of this review: the intent brief, the Change Map, and the highest-risk hunks of the sealed change. It holds no findings. Your own assignment follows; this context does not replace reading the regions it asks about with directorate_diff.",
    seal.brief ? briefBlock(seal.brief) : "",
    renderChangeMap(map),
    hunks ? `Highest-risk hunks:\n${hunks}` : "",
    "</directorate-prep>",
  ]
    .filter(Boolean)
    .join("\n\n");

class PrepState extends Schema.Class<
  PrepState,
  { readonly brand: unique symbol }
>("directorate/PrepState")({
  forks: Schema.Array(SessionIdSchema),
  prep: Schema.optional(SessionIdSchema),
  snapshot: PrepSnapshot,
}) {
  forked(session: SessionId) {
    return new PrepState({ ...this, forks: [...this.forks, session] });
  }

  /** Sessions to remove when the review closes: the prep session and every fork no run ever claimed. */
  unclaimed(seal: Seal) {
    const claimed = new Set(seal.children.map((c) => c.session));

    return [
      ...(this.prep === undefined ? [] : [this.prep]),
      ...this.forks.filter((f) => !claimed.has(f)),
    ];
  }
}

/** One specialist launch to seed: the session that launches it, the agent it runs, and its title. */
export const SeedRequestSchema = Schema.Struct({
  agent: Schema.String,
  parent: SessionIdSchema,
  title: Schema.String,
});

const isSpecialist = (agent: string) =>
  Auditor.is(agent) || SeatAgent.is(agent);

const makePrepSessions = Effect.gen(function* makePrepSessions() {
  const forks = yield* SessionForks;
  const maps = yield* ChangeMaps;
  const artifacts = yield* CaptureArtifacts;
  const states = yield* Ref.make(HashMap.empty<SealId, PrepState>());
  const released = yield* Ref.make(HashSet.empty<SealId>());
  const preparing = yield* Semaphore.make(1);

  const build = Effect.fnUntraced(function* build(
    seal: Seal,
    parent: SessionId
  ) {
    const map = Option.getOrElse(yield* maps.cached(seal), () => mapSeal(seal));

    const diff = yield* artifacts
      .readDiff(seal)
      .pipe(Effect.orElseSucceed(() => ""));

    const prefix = prepPrefix(
      seal,
      map,
      riskiestHunks(map, seal, diff.split("\n"), PREP_HUNK_LINES)
    );

    const prep = yield* forks
      .prepare(parent, `Directorate prep · ${seal.id}`, prefix)
      .pipe(Effect.orElseSucceed(() => Option.none<SessionId>()));

    return PrepState.make({
      forks: [],
      prep: Option.getOrUndefined(prep),
      snapshot: PrepSnapshot.make({
        node: seal.fingerprint,
        prefix,
        seal: seal.id,
      }),
    });
  });

  /** Invariant: the snapshot is built and recorded, read-only, before any fork of its node is created. */
  const prepared = (seal: Seal, parent: SessionId) =>
    Semaphore.withPermits(
      preparing,
      1
    )(
      Effect.gen(function* prepareOnce() {
        const known = HashMap.get(yield* Ref.get(states), seal.id);

        if (
          Option.isSome(known) &&
          known.value.snapshot.node === seal.fingerprint
        ) {
          return known.value;
        }

        const state = yield* build(seal, parent);

        yield* Ref.update(states, HashMap.set(seal.id, state));

        return state;
      })
    );

  /** Records a fork its review still runs, or removes it at once when the review was released meanwhile. */
  const adopt = Effect.fnUntraced(function* adopt(
    sealId: SealId,
    session: SessionId
  ) {
    if (HashSet.has(yield* Ref.get(released), sealId)) {
      yield* forks.remove(session);

      return Option.none<SessionId>();
    }

    yield* Ref.update(states, (all) =>
      HashMap.modify(all, sealId, (state) => state.forked(session))
    );

    return Option.some(session);
  });

  return {
    /** Whether a launch of `agent` is seeded at all: a fresh Auditor or Seat, on a host that can seed. */
    seeds: (agent: string) => forks.seeding && isSpecialist(agent),
    /**
     * A session for a fresh Auditor or Seat launch that starts with the review node's neutral prep prefix, created as
     * a child of the launching session. None for other agents, a released review, or a host that cannot seed.
     */
    seed: (seal: Seal, request: typeof SeedRequestSchema.Type) =>
      Effect.gen(function* seed() {
        if (
          !forks.seeding ||
          !isSpecialist(request.agent) ||
          HashSet.has(yield* Ref.get(released), seal.id)
        ) {
          return Option.none<SessionId>();
        }

        const state = yield* prepared(seal, request.parent);

        return yield* Effect.uninterruptibleMask((restore) =>
          restore(
            forks.fork(
              ForkRequest.make({
                agent: request.agent,
                parent: request.parent,
                prefix: state.snapshot.prefix,
                source: state.prep,
                title: request.title,
              })
            )
          ).pipe(
            Effect.flatMap(
              Option.match({
                onNone: () => Effect.succeedNone,
                onSome: (session) => adopt(seal.id, session),
              })
            )
          )
        );
      }).pipe(Effect.orElseSucceed(() => Option.none<SessionId>())),
    /** The prep snapshot of the seal's current node, if one was built. */
    snapshot: (sealId: SealId) =>
      Ref.get(states).pipe(
        Effect.map((all) =>
          Option.map(HashMap.get(all, sealId), (s) => s.snapshot)
        )
      ),
    /**
     * Closes the review's prep: no further forks, and the prep session and every fork no run claimed are removed.
     * A fork still being created when this runs is removed as soon as it exists.
     */
    release: (seal: Seal) =>
      Effect.gen(function* release() {
        yield* Ref.update(released, HashSet.add(seal.id));

        const state = yield* Ref.modify(states, (all) => [
          HashMap.get(all, seal.id),
          HashMap.remove(all, seal.id),
        ]);

        if (Option.isSome(state)) {
          yield* Effect.forEach(state.value.unclaimed(seal), forks.remove, {
            concurrency: IO_CONCURRENCY,
            discard: true,
          });
        }
      }),
  };
});

/**
 * Owns each review node's neutral prep session and the specialist forks seeded from it. Without its Layer every
 * launch starts cold and there is nothing to release.
 */
export const PrepSessions = Context.Reference<
  Effect.Success<typeof makePrepSessions>
>("directorate/PrepSessions", {
  defaultValue: () => ({
    release: () => Effect.void,
    seed: () => Effect.succeedNone,
    seeds: () => false,
    snapshot: () => Effect.succeedNone,
  }),
});

export const prepSessionsLayer = Layer.effect(PrepSessions, makePrepSessions);
