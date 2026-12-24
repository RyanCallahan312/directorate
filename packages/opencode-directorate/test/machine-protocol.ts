import assert from "node:assert/strict";

import * as NodePath from "@effect/platform-node/NodePath";
import { Cause, Context, Deferred, Effect, Exit, Layer, Scope } from "effect";
import type { Duration } from "effect";
import type { Path } from "effect/Path";
import { TestClock } from "effect/testing";
import type { AnyActorRef } from "xstate";

import { platformLayer } from "../src/composition.ts";
import { Host } from "../src/platform/host.ts";
import { KeyedActorFamily, Mailroom } from "../src/platform/mailroom.ts";
import type {
  Channel,
  RequestId,
} from "../src/platform/mailroom/reply-channel.ts";
import { RecordCommit } from "../src/records/records.ts";
import { stateConfig } from "./harness.ts";
import { runPromise, testSignal } from "./logs.ts";

export const hold = Effect.gen(function* hold() {
  const entered = yield* Deferred.make<true>();
  const release = yield* Deferred.make<true>();
  const letGo = Deferred.succeed(release, true);

  return {
    entered: Deferred.await(entered),
    letGo,
    wait: Deferred.succeed(entered, true).pipe(
      Effect.andThen(Deferred.await(release)),
      Effect.asVoid
    ),
  };
}).pipe(Effect.withSpan("Directorate.hold"));

interface ReplyKey {
  readonly channel: number;
  readonly id: RequestId;
}

type ReplyEvent =
  | (ReplyKey & { readonly kind: "open"; readonly waiting: () => boolean })
  | (ReplyKey & { readonly kind: "forget" })
  | (ReplyKey & {
      readonly answer: Exit.Exit<unknown, unknown>;
      readonly kind: "attempt";
    })
  | (ReplyKey & { readonly accepted: boolean; readonly kind: "result" });

type Event =
  | ReplyEvent
  | {
      readonly actor: AnyActorRef;
      readonly key: unknown;
      readonly kind: "hydrate";
      readonly scope: Scope.Closeable;
    }
  | { readonly kind: "store"; readonly point: string };

export const protocolTrace = () => {
  const events: Event[] = [];
  const listeners = new Set<(event: Event) => void>();

  const record = (event: Event) =>
    Effect.sync(() => {
      events.push(event);

      for (const listener of listeners) {
        listener(event);
      }
    });

  const until = <A extends Event>(is: (event: Event) => event is A) =>
    Effect.callback<A>((resume): Effect.Effect<void> | undefined => {
      const found = events.find(is);

      if (found !== undefined) {
        resume(Effect.succeed(found));

        return undefined;
      }

      const receive = (event: Event) => {
        if (is(event)) {
          listeners.delete(receive);
          resume(Effect.succeed(event));
        }
      };

      listeners.add(receive);

      return Effect.sync(() => {
        listeners.delete(receive);
      });
    });

  return {
    events,
    record,
    store: (point: string) => record({ kind: "store", point }),
    until,
  };
};

export type ProtocolTrace = ReturnType<typeof protocolTrace>;

export type ReplyResult = Extract<Event, { kind: "result" }>;

interface MailroomRecording {
  readonly beforeForget?: (key: ReplyKey) => Effect.Effect<void>;
  readonly defaultDeadline?: Duration.Input;
}

export const recordMailroom = (
  real: Mailroom["Service"],
  trace: ProtocolTrace,
  options: MailroomRecording = {}
) => {
  let nextChannel = 0;

  const recording = <A, E>(channel: Channel<A, E>): Channel<A, E> => {
    nextChannel += 1;
    const number = nextChannel;

    return {
      ...channel,
      forget: (id) =>
        (options.beforeForget?.({ channel: number, id }) ?? Effect.void).pipe(
          Effect.andThen(channel.forget(id)),
          Effect.tap(() =>
            trace.record({ channel: number, id, kind: "forget" })
          )
        ),
      open: (id) =>
        channel.open(id).pipe(
          Effect.tap((reply) =>
            trace.record({
              channel: number,
              id,
              kind: "open",
              waiting: () =>
                reply.resumes !== undefined && reply.resumes.length > 0,
            })
          )
        ),
      reply: (id, answer) =>
        trace.record({ answer, channel: number, id, kind: "attempt" }).pipe(
          Effect.andThen(channel.reply(id, answer)),
          Effect.tap((accepted) =>
            trace.record({
              accepted,
              channel: number,
              id,
              kind: "result",
            })
          )
        ),
    };
  };

  const channel = <A, E>(
    deadline?: Duration.Input
  ): Effect.Effect<Channel<A, E>> =>
    Effect.map(
      real.channel<A, E>(deadline ?? options.defaultDeadline),
      recording<A, E>
    );

  return Mailroom.of({
    ...real,
    channel,
  });
};

const recordFamilies = (
  real: KeyedActorFamily["Service"],
  trace: ProtocolTrace
) =>
  KeyedActorFamily.of({
    register: (spec) =>
      real.register({
        ...spec,
        hydrate: (key) =>
          Effect.gen(function* hydrate() {
            const scope = yield* Scope.fork(yield* Effect.scope);
            const actor = yield* Scope.provide(spec.hydrate(key), scope);
            yield* trace.record({ actor, key, kind: "hydrate", scope });

            return actor;
          }),
      }),
  });

export const protocolContext = Effect.fnUntraced(function* protocolContext(
  host: Host["Service"],
  trace: ProtocolTrace,
  options?: MailroomRecording
) {
  const platform = yield* Layer.build(
    platformLayer.pipe(Layer.provide(stateConfig))
  );

  return platform.pipe(
    Context.add(Host, host),
    Context.add(
      Mailroom,
      recordMailroom(Context.get(platform, Mailroom), trace, options)
    ),
    Context.add(
      KeyedActorFamily,
      recordFamilies(Context.get(platform, KeyedActorFamily), trace)
    )
  );
});

export const recordCommit = (
  real: RecordCommit["Service"],
  trace: ProtocolTrace
) =>
  RecordCommit.of({
    commit: (id, revision) =>
      trace.store("commit entered").pipe(
        Effect.andThen(real.commit(id, revision)),
        Effect.tap(() => trace.store("commit returned"))
      ),
  });

export const expectFailure = <A>(
  exit: Exit.Exit<unknown, unknown>,
  is: (error: unknown) => error is A
) => {
  assert.ok(Exit.isFailure(exit), "expected a typed failure");
  const { reasons } = exit.cause;
  assert.equal(reasons.length, 1, Cause.pretty(exit.cause));
  const [reason] = reasons;
  assert.ok(
    reason && Cause.isFailReason(reason) && is(reason.error),
    Cause.pretty(exit.cause)
  );

  return reason.error;
};

export const expectInterrupt = (exit: Exit.Exit<unknown, unknown>) => {
  assert.ok(
    Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause),
    "expected only caller interruption"
  );
};

export const runProtocol = async <A, E>(
  body: Effect.Effect<A, E, Scope.Scope | Path>
) =>
  await runPromise(
    body.pipe(
      Effect.scoped,
      Effect.provide(Layer.merge(TestClock.layer(), NodePath.layer))
    ),
    {
      signal: testSignal(),
    }
  );
