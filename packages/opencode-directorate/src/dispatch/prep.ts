import {
  Context,
  Effect,
  Exit,
  Fiber,
  HashMap,
  HashSet,
  Layer,
  Option,
  Ref,
  Schema,
  Scope,
  SynchronizedRef,
} from "effect";

import { Auditor, SeatAgent } from "#agents/agent.ts";
import { SessionIdSchema } from "#platform/host-id.ts";
import type { SessionId } from "#platform/host-id.ts";
import { ForkRequest, SessionForks } from "#platform/platform.ts";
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

/** One review node's prep: its frozen prefix and, on a host that forks natively, the prep session forks start from. */
class PrepNode extends Schema.Class<
  PrepNode,
  { readonly brand: unique symbol }
>("directorate/PrepNode")({
  snapshot: PrepSnapshot,
  source: Schema.optional(SessionIdSchema),
}) {}

/**
 * Everything one review's prep owns, in a Scope forked from the activation's: closing it removes each prep session,
 * interrupts a node still being prepared (a prep session created meanwhile is removed once it exists), and removes
 * every fork whose run the releasing seal does not claim. `claimed` is set only by a release; when the activation
 * closes first nobody knows which forks a run claimed, so the forks stay and only the prep sessions go.
 */
interface ReviewPrep {
  readonly claimed: Ref.Ref<Option.Option<ReadonlySet<SessionId>>>;
  readonly nodes: HashMap.HashMap<string, Fiber.Fiber<PrepNode>>;
  readonly scope: Scope.Closeable;
}

interface PrepRegistry {
  readonly released: HashSet.HashSet<SealId>;
  readonly reviews: HashMap.HashMap<SealId, ReviewPrep>;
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
  const activation = yield* Effect.scope;

  const registry = yield* SynchronizedRef.make<PrepRegistry>({
    released: HashSet.empty(),
    reviews: HashMap.empty(),
  });

  const removeSource = Option.match({
    onNone: () => Effect.void,
    onSome: forks.remove,
  });

  /** Invariant: the snapshot is built before any fork of its node is created; its prep session belongs to the review's Scope. */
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

    // Why: acquisition is uninterruptible, so a release during the host's prepare removes the session once it exists.
    const source = yield* Effect.acquireRelease(
      forks
        .prepare(parent, `Directorate prep · ${seal.id}`, prefix)
        .pipe(Effect.orElseSucceed(() => Option.none<SessionId>())),
      removeSource
    );

    return PrepNode.make({
      snapshot: PrepSnapshot.make({
        node: seal.fingerprint,
        prefix,
        seal: seal.id,
      }),
      source: Option.getOrUndefined(source),
    });
  });

  const reviewPrep = (registered: PrepRegistry, sealId: SealId) =>
    Option.match(HashMap.get(registered.reviews, sealId), {
      onNone: () =>
        Effect.all(
          {
            claimed: Ref.make(Option.none<ReadonlySet<SessionId>>()),
            nodes: Effect.succeed(
              HashMap.empty<string, Fiber.Fiber<PrepNode>>()
            ),
            scope: Scope.fork(activation),
          },
          { concurrency: 1 }
        ),
      onSome: Effect.succeed,
    });

  /**
   * The review's prep and the node's build, registered before any host I/O: none once the review was released. The
   * first seed of a node starts its build in the review's Scope, so a launcher's deadline never cancels it and
   * concurrent seeds of one node share it; other reviews never wait on it.
   */
  const admit = (seal: Seal, parent: SessionId) =>
    SynchronizedRef.modifyEffect(registry, (registered) =>
      HashSet.has(registered.released, seal.id)
        ? Effect.succeed([Option.none(), registered] as const)
        : Effect.gen(function* register() {
            const review = yield* reviewPrep(registered, seal.id);
            const known = HashMap.get(review.nodes, seal.fingerprint);

            const node = Option.isSome(known)
              ? known.value
              : yield* build(seal, parent).pipe(
                  Scope.provide(review.scope),
                  Effect.forkIn(review.scope)
                );

            const kept = {
              ...review,
              nodes: HashMap.set(review.nodes, seal.fingerprint, node),
            };

            return [
              Option.some({ node, review: kept }),
              {
                ...registered,
                reviews: HashMap.set(registered.reviews, seal.id, kept),
              },
            ] as const;
          })
    );

  const removeUnclaimed = (review: ReviewPrep, session: SessionId) =>
    Ref.get(review.claimed).pipe(
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.void,
          onSome: (claimed) =>
            claimed.has(session) ? Effect.void : forks.remove(session),
        })
      )
    );

  /** Hands a fork to its review's Scope, or removes it at once when the review was released meanwhile. */
  const adopt = Effect.fnUntraced(function* adopt(
    sealId: SealId,
    review: ReviewPrep,
    session: SessionId
  ) {
    const kept = yield* SynchronizedRef.modifyEffect(registry, (registered) =>
      HashSet.has(registered.released, sealId)
        ? Effect.succeed([false, registered] as const)
        : Scope.addFinalizer(
            review.scope,
            removeUnclaimed(review, session)
          ).pipe(Effect.as([true, registered] as const))
    );

    if (!kept) {
      yield* forks.remove(session);

      return Option.none<SessionId>();
    }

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
        if (!forks.seeding || !isSpecialist(request.agent)) {
          return Option.none<SessionId>();
        }

        const slot = yield* admit(seal, request.parent);

        if (Option.isNone(slot)) {
          return Option.none<SessionId>();
        }

        const { node, review } = slot.value;
        const built = yield* Fiber.await(node);

        if (Exit.isFailure(built)) {
          return Option.none<SessionId>();
        }

        return yield* Effect.uninterruptibleMask((restore) =>
          restore(
            forks.fork(
              ForkRequest.make({
                agent: request.agent,
                parent: request.parent,
                prefix: built.value.snapshot.prefix,
                source: built.value.source,
                title: request.title,
              })
            )
          ).pipe(
            Effect.flatMap(
              Option.match({
                onNone: () => Effect.succeedNone,
                onSome: (session) => adopt(seal.id, review, session),
              })
            )
          )
        );
      }).pipe(Effect.orElseSucceed(() => Option.none<SessionId>())),
    /** The prep snapshot of the seal's current node, if one was built. */
    snapshot: (seal: Seal) =>
      SynchronizedRef.get(registry).pipe(
        Effect.map((registered) =>
          HashMap.get(registered.reviews, seal.id).pipe(
            Option.flatMap((review) =>
              HashMap.get(review.nodes, seal.fingerprint)
            ),
            Option.flatMap((node) => Option.fromNullishOr(node.pollUnsafe())),
            Option.flatMap(Exit.getSuccess),
            Option.map((node) => node.snapshot)
          )
        )
      ),
    /**
     * Closes the review's prep: no further forks, and every prep session and every fork no run claimed are removed.
     * A prep session or fork still being created when this runs is removed as soon as it exists.
     */
    release: (seal: Seal) =>
      Effect.gen(function* release() {
        const review = yield* SynchronizedRef.modify(registry, (registered) => [
          HashMap.get(registered.reviews, seal.id),
          {
            released: HashSet.add(registered.released, seal.id),
            reviews: HashMap.remove(registered.reviews, seal.id),
          },
        ]);

        if (Option.isSome(review)) {
          yield* Ref.set(
            review.value.claimed,
            Option.some(new Set(seal.children.flatMap((c) => c.session ?? [])))
          );
          yield* Scope.close(review.value.scope, Exit.void);
        }
      }),
  };
});

/**
 * Owns each review node's neutral prep session and the specialist forks seeded from it, in Scopes the activation
 * closes as their backstop.
 */
export class PrepSessions extends Context.Service<
  PrepSessions,
  Effect.Success<typeof makePrepSessions>
>()("directorate/PrepSessions") {
  static readonly layer = Layer.effect(PrepSessions, makePrepSessions);
}
