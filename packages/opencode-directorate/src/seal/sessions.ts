// Directorate sessions: which seal each OpenCode session works on, the host operations on those sessions, and the door
// every write to a review (its seal and its ledger) goes through.
//
// `Sessions` is a port. The plugin provides it with the live Review bureau (workflow/review/bureau.ts), one Review actor
// per seal; `Sessions.layer` is the lock-based door over Records it replaced, kept for tests that build it directly until
// it is deleted. Both share `sessionsBase`: the session bindings and markers, and the door's steps (load, admit,
// transition, commit). `test/sessions-port.ts` checks the port's contract against either.
import type { SessionMessage } from "@opencode/schema/session-message";
import {
  Context,
  Effect,
  HashMap,
  Layer,
  Option,
  Predicate,
  Ref,
  Schedule,
  Schema,
  Stream,
} from "effect";
import type { PlatformError } from "effect/PlatformError";

import {
  budgetLine,
  dispatchableNamed,
  Liaison,
} from "../feature/agents/agent.ts";
import type { Actor } from "../feature/agents/agent.ts";
import { outstandingDispatches } from "../feature/dispatch/lifecycle.ts";
import { Ledger } from "../feature/ledger/entry.ts";
import { ignore } from "../platform/error.ts";
import { SessionIdSchema } from "../platform/host-id.ts";
import type { CallId, SessionId } from "../platform/host-id.ts";
import { Host, keyedLock, ToolCatalog } from "../platform/platform.ts";
import type { MailroomError } from "../platform/platform.ts";
import { ActiveSeal, Records, SealUnavailable } from "../records/records.ts";
import { budget, PhaseSchema } from "../workflow/review/window.ts";
import {
  admit,
  AdmissionFactsSchema,
  isRecoveryWake,
  isToolCall,
  skips,
  writes,
} from "./door.ts";
import type { Quiet, Revision, ToolCall, Writer } from "./door.ts";
import { Seal } from "./record.ts";
import { SealIdSchema, sealIdIn } from "./seal-id.ts";
import type { SealId } from "./seal-id.ts";

const SEAL_ENTRY = "directorate-seal";

/** The seal and Liaison session a subagent call was launched for. */
export const LaunchSchema = Schema.Struct({
  parent: SessionIdSchema,
  seal: SealIdSchema,
});

/** What `observe` sees: a committed seal, and its budget phase when it was seen. */
export const ObservedSchema = Schema.Struct({ phase: PhaseSchema, seal: Seal });

/** How often the lock-based door looks at a seal it observes. */
const OBSERVE_EVERY = "1 second";

const participant = (s: Seal, sessionID: SessionId) =>
  s.ownerSession === sessionID ||
  s.children.some((ch) => ch.session === sessionID);

/**
 * What both doors share: which seal each session works on, the host's records of its sessions, the session's
 * `directorate-seal` entry, and the door's own steps (load, admit, transition, then commit). The lock-based door below and
 * the live Review actor each run those steps their own way.
 */
export const sessionsBase = Effect.gen(function* sessionsBase() {
  const host = yield* Host;
  const store = yield* Records;
  const catalog = yield* ToolCatalog;
  /**
   * session -> seal id, for the Liaison and the Auditors/Seats/Compliance it dispatched. A cache: the Liaison's
   * `directorate-seal` instruction entry is the durable record, and a child reaches it through its parent session.
   */
  const bindings = yield* Ref.make(HashMap.empty<SessionId, SealId>());
  /** Per session: writing, comparing, and removing its `directorate-seal` entry happen one at a time. */
  const markers = yield* keyedLock;

  const boundTo = (sessionID: SessionId) =>
    Ref.get(bindings).pipe(
      Effect.map((m) => Option.getOrUndefined(HashMap.get(m, sessionID)))
    );

  const bind = (sessionID: SessionId, sealId: SealId) =>
    Ref.update(bindings, HashMap.set(sessionID, sealId));

  const interrupt = (sessionID: SessionId) =>
    host.session
      .interrupt({ resume: false, sessionID })
      .pipe(ignore(`could not interrupt ${sessionID}`));

  const info = Effect.fnUntraced(function* info(sessionID: SessionId) {
    return Option.getOrUndefined(
      yield* host.session.get({ sessionID }).pipe(Effect.option)
    );
  });

  /** The seal id in a session's `directorate-seal` instruction entry (written by `record`), if any. */
  const recordedSeal = Effect.fnUntraced(function* recordedSeal(
    sessionID: SessionId
  ) {
    const entries = yield* host.session.instructions.entry
      .list({ sessionID })
      .pipe(Effect.orElseSucceed(() => []));

    const value = entries.find((e) => e.key === SEAL_ENTRY)?.value;

    return Predicate.isString(value) ? sealIdIn(value) : undefined;
  });

  /** The unreported seal this session belongs to, recovered from persisted records after reload. */
  const active = Effect.fn("Sessions.active")(function* active(
    sessionID: SessionId
  ) {
    const cached = yield* boundTo(sessionID);

    const loadActive = (id: SealId | undefined) =>
      id
        ? store
            .find(id)
            .pipe(
              Effect.map((s) =>
                s && !s.reportedAt && participant(s, sessionID) ? s : undefined
              )
            )
        : Effect.undefined;

    const bound = yield* loadActive(cached);

    if (bound) {
      return bound;
    }

    // Unbind only if no other fiber rebound the session while the seal loaded.
    if (cached) {
      yield* Ref.update(bindings, (m) =>
        Option.getOrUndefined(HashMap.get(m, sessionID)) === cached
          ? HashMap.remove(m, sessionID)
          : m
      );
    }

    let seal = yield* loadActive(yield* recordedSeal(sessionID));

    if (!seal) {
      const child = yield* info(sessionID);

      if (child?.parentID) {
        seal = yield* loadActive(yield* recordedSeal(child.parentID));

        // After takeover the host's parent link is unchanged, but the former Liaison no longer records this seal.
        if (!seal && dispatchableNamed(child.agent)) {
          seal = (yield* store.list()).find(
            (s) =>
              !s.reportedAt && s.children.some((ch) => ch.session === sessionID)
          );
        }
      }
    }

    if (seal) {
      yield* bind(sessionID, seal.id);
    }

    return seal;
  });

  /** The seal, with a participating session bound to it. */
  /** Binds `sessionID` to `seal` if it takes part in the open review; the seal is handed back. */
  const attend = Effect.fnUntraced(function* attend(
    sessionID: SessionId,
    seal: Seal
  ) {
    if (participant(seal, sessionID) && !seal.reportedAt) {
      yield* bind(sessionID, seal.id);
    }

    return seal;
  });

  const sealFor = Effect.fn("Sessions.sealFor")(function* sealFor(
    sessionID: SessionId,
    sealId: SealId
  ) {
    return yield* attend(sessionID, yield* store.load(sealId));
  });

  /** Records the Liaison's review on its session: the model reads it, and `active` finds the seal by it after a reload. */
  const record = (sessionID: SessionId, seal: Seal) =>
    markers.withLock(
      sessionID,
      host.session.instructions.entry
        .put({
          key: SEAL_ENTRY,
          sessionID,
          value: `Active Directorate containment seal ${seal.id} (${seal.mode}): ${seal.description}. Pass this seal id to every directorate_* tool and assignment.`,
        })
        .pipe(ignore("could not set seal instructions", "Warn"))
    );

  /** Removes a session's entry if it still records `sealId`: a review recorded since then keeps its entry. */
  const forget = (sessionID: SessionId, sealId: SealId) =>
    markers.withLock(
      sessionID,
      Effect.gen(function* forgetLocked() {
        if ((yield* recordedSeal(sessionID)) !== sealId) {
          return;
        }

        yield* host.session.instructions.entry
          .remove({ key: SEAL_ENTRY, sessionID })
          .pipe(ignore("could not clear seal instructions"));
      })
    );

  // ---------- the door's steps ----------

  /**
   * Whether `writer` may change `seal`: "write" runs the transition and saves what it hands back, "read" runs it on a
   * reported seal and saves nothing, "skip" leaves a reported seal alone without running it. A model step that began
   * before the deadline still sees the tools stripped at lockdown, and the door may have been busy past it: the facts
   * are read at admission.
   */
  const admitted = Effect.fnUntraced(function* admitted(
    seal: Seal,
    writer: Writer
  ) {
    const facts = AdmissionFactsSchema.make({
      keeps: isToolCall(writer)
        ? yield* catalog.keeps(writer.actor.agent, writer.tool)
        : true,
      phase: (yield* budget(seal.window)).phase,
    });

    return yield* Effect.fromResult(admit(seal, writer, facts));
  });

  /** Writes what a revision changed: the report with its seal, the ledger before the seal, or either alone. */
  const persist = (sealId: SealId, revision: Revision<unknown>) => {
    if (revision.report !== undefined) {
      return store.publish(revision.seal, revision.report);
    }

    if (revision.seal && revision.ledger) {
      return store.saveBoth(revision.seal, revision.ledger);
    }

    if (revision.ledger) {
      return store.saveLedger(sealId, revision.ledger);
    }

    return revision.seal ? store.save(revision.seal) : Effect.void;
  };

  /** The seal as the door reads it: a tool caller that participates in it is bound to it on the way. */
  const loaded = (sealId: SealId, writer: Writer) =>
    isToolCall(writer)
      ? sealFor(writer.actor.session, sealId)
      : store.load(sealId);

  /** The review a transition reads: the seal as loaded, its ledger when asked for, and a write-ahead save. */
  const reviewOf = (
    seal: Seal,
    save: (
      revision: Revision<undefined>
    ) => Effect.Effect<void, Effect.Error<ReturnType<typeof persist>>>
  ) => ({
    /** Saves `next` now, before an outside effect the transition goes on to cause; the door still saves the result. */
    checkpoint: (next: Seal) => save({ out: undefined, seal: next }),
    ledger: store.loadLedger(seal.id),
    seal,
  });

  type Review = ReturnType<typeof reviewOf>;

  /**
   * The door up to its commit: loads the seal, applies the guards `writer` is subject to, and runs `transition` on it
   * (its checkpoints are saved as they come). A writer that leaves a reported seal alone is not run (`revision`
   * undefined). `commit` then saves what the transition handed back.
   */
  const stage = Effect.fnUntraced(function* stage<
    T extends Revision<unknown>,
    E,
    R,
  >(
    sealId: SealId,
    writer: Writer,
    transition: (review: Review) => Effect.Effect<T, E, R>
  ) {
    const seal = yield* loaded(sealId, writer);
    const admission = yield* admitted(seal, writer);

    if (skips(admission)) {
      return { admission, revision: undefined, seal };
    }

    const revision = yield* transition(
      reviewOf(seal, (r) =>
        writes(admission) ? persist(sealId, r) : Effect.void
      )
    );

    return { admission, revision, seal };
  });

  /** Saves what a staged transition changed, if its writer may write; the seal as committed. */
  const commit = (
    sealId: SealId,
    staged: Effect.Success<ReturnType<typeof stage>>
  ) =>
    staged.revision && writes(staged.admission)
      ? persist(sealId, staged.revision).pipe(
          Effect.as(staged.revision.seal ?? staged.seal)
        )
      : Effect.succeed(staged.seal);

  /** What `close` does in either door: running children stop, and the seal's bindings and record go. */
  const release = Effect.fnUntraced(function* release(seal: Seal) {
    yield* Effect.forEach(
      outstandingDispatches(seal).flatMap((ch) =>
        ch.session ? [ch.session] : []
      ),
      interrupt,
      { concurrency: "unbounded", discard: true }
    );
    yield* Ref.update(
      bindings,
      HashMap.filter((id) => id !== seal.id)
    );

    if (seal.ownerSession) {
      yield* forget(seal.ownerSession, seal.id);
    }
  });

  return {
    active,
    admitted,
    /** The session's agent, as the host falls back to when a permission request names none. */
    agent: (sessionID: SessionId) =>
      info(sessionID).pipe(Effect.map((i) => i?.agent)),
    attend,
    bind,
    /** Seal ids some session is bound to. */
    boundSeals: Ref.get(bindings).pipe(
      Effect.map((m) => new Set(HashMap.values(m)))
    ),
    boundTo,
    commit,
    directory: (sessionID: SessionId) =>
      info(sessionID).pipe(Effect.map((i) => i?.location.directory)),
    forget,
    /** The host's record of a session, or none if it is gone or was never one. */
    info,
    interrupt,
    loaded,
    /**
     * Tells the seal's owner session something without starting a turn. With `id`, the host admits it once: a notice
     * sent again under the same id is the one already queued or shown.
     */
    notify: (seal: Seal, text: string, id?: SessionMessage.ID) =>
      seal.ownerSession
        ? host.session
            .synthetic(
              id === undefined
                ? { resume: false, sessionID: seal.ownerSession, text }
                : { id, resume: false, sessionID: seal.ownerSession, text }
            )
            .pipe(ignore(`could not notify the owner of ${seal.id}`, "Warn"))
        : Effect.void,
    persist,
    record,
    recordedSeal,
    release,
    sealFor,
    stage,
    store,
    /** A resumed seal's new owner session takes it over from the previous one. */
    takeOver: Effect.fn("Sessions.takeOver")(function* takeOver(
      seal: Seal,
      previousOwner: SessionId | undefined
    ) {
      const owner = seal.ownerSession;

      if (!owner) {
        return;
      }

      yield* Ref.update(bindings, (m) =>
        HashMap.set(
          previousOwner ? HashMap.remove(m, previousOwner) : m,
          owner,
          seal.id
        )
      );

      if (previousOwner && previousOwner !== owner) {
        yield* forget(previousOwner, seal.id);
      }

      yield* record(owner, seal);
    }),
  };
});

/** The review a door's transition reads: the seal as loaded, its ledger when asked for, and a write-ahead save. */
export type DoorReview = Parameters<
  Parameters<Effect.Success<typeof sessionsBase>["stage"]>[2]
>[0];

/** What a door's own steps may fail with, besides the transition's own failures. */
export type DoorStepError =
  | Effect.Error<ReturnType<Effect.Success<typeof sessionsBase>["loaded"]>>
  | Effect.Error<ReturnType<Effect.Success<typeof sessionsBase>["admitted"]>>
  | Effect.Error<ReturnType<Effect.Success<typeof sessionsBase>["persist"]>>;

const make = Effect.gen(function* make() {
  const base = yield* sessionsBase;
  const { store } = base;

  /**
   * Subagent call -> the seal and Liaison session it was launched for, until the subagent tool returns. A report can
   * close the seal before the launch links to its child session; the late child is stopped, not left running unowned.
   */
  const launches = yield* Ref.make(
    HashMap.empty<CallId, typeof LaunchSchema.Type>()
  );

  /** Seal id -> how many of this instance's fibers hold its lock in the door now. */
  const writing = yield* Ref.make(HashMap.empty<SealId, number>());
  /** Each memo table's way to free a reported seal's entry. */
  const memos = new Set<(sealId: SealId) => void>();

  // ---------- the door ----------

  /**
   * What the door itself may fail with, besides the transition's own failures. The actor-backed door fails with the
   * Mailroom's errors too (a command that timed out, a writer that stopped, a reload); this one never does.
   */
  type DoorError =
    | Effect.Error<ReturnType<typeof store.withLock<never, never, never>>>
    | DoorStepError
    | MailroomError;

  /** Counts the fiber in the door for `sealId` while `body` runs: `claimed` lists the seal meanwhile. */
  const inDoor = <A, E, R>(sealId: SealId, body: Effect.Effect<A, E, R>) =>
    Effect.acquireUseRelease(
      Ref.update(writing, (m) =>
        HashMap.set(
          m,
          sealId,
          Option.getOrElse(HashMap.get(m, sealId), () => 0) + 1
        )
      ),
      () => body,
      () =>
        Ref.update(writing, (m) => {
          const left = Option.getOrElse(HashMap.get(m, sealId), () => 1) - 1;

          return left > 0
            ? HashMap.set(m, sealId, left)
            : HashMap.remove(m, sealId);
        })
    );

  /**
   * The one door: under the seal's cross-process lock it loads the review, applies the guards `writer` is subject to,
   * runs `transition`, saves what it changed, and returns its output. Writers that leave a reported seal alone get
   * nothing back from one.
   */
  function mutate<T extends Revision<unknown>, E, R>(
    sealId: SealId,
    writer: Quiet,
    transition: (review: DoorReview) => Effect.Effect<T, E, R>
  ): Effect.Effect<T["out"] | undefined, DoorError | E, R>;
  function mutate<T extends Revision<unknown>, E, R>(
    sealId: SealId,
    writer: Writer,
    transition: (review: DoorReview) => Effect.Effect<T, E, R>
  ): Effect.Effect<T["out"], DoorError | E, R>;
  function mutate<T extends Revision<unknown>, E, R>(
    sealId: SealId,
    writer: Writer,
    transition: (review: DoorReview) => Effect.Effect<T, E, R>
  ) {
    const body = Effect.gen(function* review() {
      const staged = yield* base.stage(sealId, writer, transition);
      yield* base.commit(sealId, staged);

      return staged.revision?.out;
    });

    return store.withLock(
      sealId,
      inDoor(
        sealId,
        isRecoveryWake(writer) ? Effect.uninterruptible(body) : body
      )
    );
  }

  /** Runs `body` on the seal through the door, after the guards `call` is subject to; it hands back no change, so nothing is written. */
  const read = <A, E, R>(
    sealId: SealId,
    call: ToolCall,
    body: (seal: Seal) => Effect.Effect<A, E, R>
  ) =>
    mutate(sealId, call, ({ seal }) =>
      Effect.map(body(seal), (out) => ({ out }))
    );

  // ---------- observing ----------

  /**
   * The committed seal now, then again after every committed change to it and whenever its budget phase moves on (the
   * same seal, the new phase), until a reported seal ends the stream. Consecutive elements may repeat a seal; none is
   * skipped for a change that is committed and read. Interrupting the consumer stops it. A seal that cannot be read
   * fails it. This implementation looks every second, rereading the seal only when its record was written since (a
   * stat, then a read); the actor-backed one follows the live review.
   */
  const observe = (
    sealId: SealId
  ): Stream.Stream<
    typeof ObservedSchema.Type,
    Effect.Error<ReturnType<typeof store.load>> | PlatformError | MailroomError
  > =>
    Stream.suspend(() => {
      let seenAt: number | undefined | null = null;
      let current: Seal | undefined;
      let shown: typeof ObservedSchema.Type | undefined;

      const look = Effect.gen(function* look() {
        const at = yield* store.modifiedAt(sealId);
        const written = at !== seenAt || current === undefined;

        if (written) {
          current = yield* store.load(sealId);
          seenAt = at;
        }

        const seal = current ?? (yield* store.load(sealId));
        const { phase } = yield* budget(seal.window);

        if (!written && shown && shown.phase === phase) {
          return Option.none();
        }

        shown = ObservedSchema.make({ phase, seal });

        return Option.some(shown);
      });

      return Stream.fromEffectSchedule(
        look,
        Schedule.spaced(OBSERVE_EVERY)
      ).pipe(
        Stream.filter(Option.isSome),
        Stream.map((seen) => seen.value),
        Stream.takeUntil((seen) => seen.seal.reportedAt !== undefined)
      );
    });

  // ---------- launches in flight ----------

  /**
   * Records that the Liaison of `parent` made subagent call `call` for `seal`, open until `takeOrigin(call)`. Recording
   * a call again replaces its origin. A reload forgets every launch in flight.
   */
  const launch = (call: CallId, seal: SealId, parent: SessionId) =>
    Ref.update(launches, HashMap.set(call, { parent, seal }));

  /** The seals of the subagent calls `parent` made that are still open, reported seals included. */
  const launchesBy = (parent: SessionId) =>
    Ref.get(launches).pipe(
      Effect.map(
        (m) =>
          new Set(
            [...HashMap.values(m)].flatMap((l) =>
              l.parent === parent ? [l.seal] : []
            )
          )
      )
    );

  /** Removes `call`'s origin and returns the seal it was launched for, in one step; none if it was taken or never made. */
  const takeOrigin = (call: CallId) =>
    Ref.modify(launches, (m) => [
      Option.getOrUndefined(HashMap.get(m, call))?.seal,
      HashMap.remove(m, call),
    ]);

  /**
   * Whether `sealId` still has subagent calls open: a reported review lingers while it does, so a child that appears
   * after the report is stopped rather than adopted.
   */
  const lingering = (sealId: SealId) =>
    Ref.get(launches).pipe(
      Effect.map((m) => [...HashMap.values(m)].some((l) => l.seal === sealId))
    );

  // ---------- per-review memo ----------

  /**
   * A memo table for values that stay fixed while a review is open (the Liaison's frozen settings line). Each table's
   * `(sealId, load)` runs `load` until it first succeeds for that seal, then answers with that value, `undefined`
   * included, until the review is reported; a failure is not kept, so the next call loads again. Two loads that race
   * keep the first to finish. Reporting a seal (`close`) frees its entry in every table. Make tables once, at
   * registration: each lives as long as this Sessions.
   */
  const memo = <A>() =>
    Effect.sync(() => {
      const frozen = new Map<SealId, { readonly value: A }>();

      memos.add((sealId) => {
        frozen.delete(sealId);
      });

      return <E, R>(sealId: SealId, load: Effect.Effect<A, E, R>) =>
        Effect.suspend(() => {
          const kept = frozen.get(sealId);

          return kept
            ? Effect.succeed(kept.value)
            : load.pipe(
                Effect.map((value) => {
                  const raced = frozen.get(sealId);

                  if (raced) {
                    return raced.value;
                  }

                  frozen.set(sealId, { value });

                  return value;
                })
              );
        });
    });

  // ---------- live writers ----------

  /**
   * Runs `body` while the review stands still: ActiveSeal's `quiesced`. Here it holds the seal's lock, which finishes
   * an unfinished pair commit first; failing to take it is SealUnavailable with the lock's own message.
   */
  const quiesced = <A, E, R>(sealId: SealId, body: Effect.Effect<A, E, R>) =>
    store.withLock(sealId, Effect.exit(body)).pipe(
      Effect.mapError(
        (failure) =>
          new SealUnavailable({ message: failure.message, seal: sealId })
      ),
      Effect.flatten
    );

  /**
   * ActiveSeal's `claimed`: whether the seal has a live writer. Here: this instance's door holds its lock now, or a
   * session is bound to it. Another process's writer still shows only through the seal's lock.
   */
  const claimed = (sealId: SealId) =>
    Effect.all([Ref.get(writing), base.boundSeals]).pipe(
      Effect.map(
        ([door, bound]) => HashMap.has(door, sealId) || bound.has(sealId)
      )
    );

  return {
    active: base.active,
    agent: base.agent,
    bind: base.bind,
    boundSeals: base.boundSeals,
    boundTo: base.boundTo,
    claimed,
    /**
     * Ends every session's work on a reported seal: running children stop, its bindings and record go, and its memo
     * entries are freed.
     */
    close: Effect.fn("Sessions.close")(function* close(seal: Seal) {
      for (const free of memos) {
        free(seal.id);
      }

      yield* base.release(seal);
    }),
    directory: base.directory,
    info: base.info,
    interrupt: base.interrupt,
    launch,
    launchesBy,
    lingering,
    memo,
    mutate,
    notify: base.notify,
    observe,
    quiesced,
    read,
    record: base.record,
    recordedSeal: base.recordedSeal,
    sealFor: base.sealFor,
    takeOrigin,
    takeOver: base.takeOver,
  };
});

export class Sessions extends Context.Service<
  Sessions,
  Effect.Success<typeof make>
>()("directorate/Sessions") {
  static readonly layer = Layer.effect(Sessions, make);
}

/** Sessions, answering records' ActiveSeal port. */
export const sealLayer = Layer.effect(
  ActiveSeal,
  Effect.map(Effect.service(Sessions), (sessions) =>
    ActiveSeal.of({
      active: sessions.active,
      claimed: sessions.claimed,
      directory: sessions.directory,
      quiesced: sessions.quiesced,
    })
  )
).pipe(Layer.provideMerge(Sessions.layer));

/** A tool result; while the seal is open, it ends with the caller's budget line (the Liaison's for unknown callers). */
export const done = Effect.fnUntraced(function* done(
  seal: Seal,
  text: string,
  by?: Actor
) {
  return {
    content: seal.reportedAt
      ? text
      : `${text}\n\n${yield* budgetLine(by?.role ?? Liaison, seal.window)}`,
  };
});

/** A new review's first seal and ledger. */
const OpenedSchema = Schema.Struct({ ledger: Ledger, seal: Seal });

/**
 * Opens review `id`, the door's sibling for a review that does not exist yet: `attempt` captures into the new seal's
 * directory and hands back the first seal and ledger, written together. If it fails before they are, the directory goes.
 * It needs no host session, so a review opens wherever capture runs.
 */
export const openReview = <A, E, R>(
  id: SealId,
  attempt: Effect.Effect<typeof OpenedSchema.Type & { readonly out: A }, E, R>
) =>
  Effect.flatMap(Effect.service(Records), (store) =>
    store.create(
      id,
      attempt.pipe(
        Effect.flatMap((opened) =>
          store.saveBoth(opened.seal, opened.ledger).pipe(Effect.as(opened.out))
        )
      )
    )
  );
