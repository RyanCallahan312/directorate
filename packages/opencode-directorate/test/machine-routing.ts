import assert from "node:assert/strict";

import { sendAndAwait } from "@xstate/effect";
import type { EffectActor } from "@xstate/effect";
import { Effect, Predicate, Schema } from "effect";
import { isMachineSnapshot } from "xstate";
import type {
  AnyMachineSnapshot,
  AnyStateMachine,
  AnyTransitionDefinition,
  EventFromLogic,
  EventObject,
  EventRejection,
  InputFrom,
  StandardSchemaV1,
  StateNode,
  TransitionInspectionEvent,
} from "xstate";

export const checkSchema = <A>(
  schema: StandardSchemaV1 | undefined,
  value: A,
  label: string
) => {
  if (schema === undefined) {
    return;
  }

  // setupEffect retains the Effect schema on its Standard adapter; actors carry decoded values.
  const decoded = Schema.isSchema(schema)
    ? Schema.toStandardSchemaV1(Schema.toType(schema))
    : schema;

  const result = decoded["~standard"].validate(value);

  assert.ok(
    !(result instanceof Promise),
    `${label}: expected a synchronous schema`
  );
  assert.equal(result.issues, undefined, label);
};

export const checkInput = <M extends AnyStateMachine>(
  machine: M,
  input: InputFrom<M>
) => checkSchema(machine.schemas?.input, input, `${machine.id} input`);

const leaves = (node: StateNode): readonly string[] => {
  if (node.type === "history") {
    return [];
  }

  const children = Object.values(node.states);

  return children.length === 0
    ? [node.path.join(".")]
    : children.flatMap(leaves);
};

export const coverage = (
  machine: AnyStateMachine,
  transient: readonly string[] = []
) => {
  const liveSeen = new Set<string>();
  const edgeSeen = new Set<string>();
  const received = new Set<string>();
  const snapshots = new Set<AnyMachineSnapshot>();
  const expected = leaves(machine.root);

  const assertSchemas = () => {
    assert.ok(
      machine.schemas?.context,
      `${machine.id} has no root context schema`
    );

    for (const snapshot of snapshots) {
      checkSchema(
        machine.schemas?.context,
        snapshot.context,
        `${machine.id} context`
      );

      for (const node of snapshot.nodes) {
        checkSchema(
          node.schemas?.context,
          snapshot.context,
          `${node.id} context`
        );

        if (node.path.length > 0) {
          checkSchema(
            node.schemas?.input,
            snapshot.getInputs()[node.id],
            `${node.id} input`
          );
        }
      }

      if (snapshot.status === "done") {
        checkSchema(
          machine.schemas?.output,
          snapshot.output,
          `${machine.id} output`
        );
      }
    }
  };

  return {
    assertComplete: () => {
      assertSchemas();
      assert.deepEqual(
        transient.filter((leaf) => !expected.includes(leaf)),
        [],
        `${machine.id}: unknown transient leaves`
      );
      assert.deepEqual(
        expected.filter(
          (leaf) => !transient.includes(leaf) && !liveSeen.has(leaf)
        ),
        [],
        `${machine.id}: unwitnessed live leaves`
      );
      assert.deepEqual(
        transient.filter((leaf) => !edgeSeen.has(leaf)),
        [],
        `${machine.id}: unwitnessed transient leaves`
      );
      assert.deepEqual(
        Object.keys(machine.schemas?.events ?? {}).filter(
          (event) => !received.has(event)
        ),
        [],
        `${machine.id}: unwitnessed external event types`
      );
    },
    assertSchemas,
    /** Call only alongside a witness for the independent live outcome. */
    edge: (
      steps: readonly (readonly [
        AnyMachineSnapshot,
        unknown,
        readonly AnyTransitionDefinition[],
      ])[],
      source: string,
      target: string
    ) => {
      assert.ok(
        steps.some((step) =>
          step[2].some(
            (transition) =>
              transition.source.path.join(".") === source &&
              transition.target?.some((node) => node.path.join(".") === target)
          )
        ),
        `missing microstep: ${source} → ${target}`
      );
      edgeSeen.add(source);
      edgeSeen.add(target);

      for (const [snapshot] of steps) {
        snapshots.add(snapshot);
      }
    },
    record: (snapshot: AnyMachineSnapshot) => {
      snapshots.add(snapshot);

      for (const node of snapshot.nodes) {
        liveSeen.add(node.path.join("."));
      }
    },
    recordEvent: (event: EventObject) => {
      const { type, ...payload } = event;
      const schema = machine.schemas?.events?.[type];

      if (schema !== undefined) {
        checkSchema(schema, payload, `${machine.id} ${type}`);
        received.add(type);
      }
    },
  };
};

type Coverage = ReturnType<typeof coverage>;

export const observe = <M extends AnyStateMachine>(
  actor: EffectActor<M>,
  witness: Coverage
) => {
  const letters: EventRejection[] = [];
  const trace: TransitionInspectionEvent[] = [];
  const initial = actor.getSnapshot();
  const listeners = new Set<() => void>();

  const inspection = actor.inspect((item) => {
    if (
      item.type === "@xstate.transition" &&
      Predicate.hasProperty(item.actorRef, "address") &&
      item.actorRef.address === actor.address
    ) {
      trace.push(item);

      for (const listener of listeners) {
        listener();
      }
    }
  });

  const rejected = actor.system.onRejectedEvent((letter: EventRejection) =>
    letters.push(letter)
  );

  const handled = (item: TransitionInspectionEvent, index: number) => {
    const previous = trace[index - 1]?.snapshot ?? initial;

    assert.ok(
      item.snapshot !== previous || item.actions.length > 0,
      `${actor.logic.id} silently dropped ${item.event.type}`
    );
  };

  return {
    assertNoRejections: () => {
      assert.deepEqual(
        letters.map(({ event, reason }) => ({ reason, type: event.type })),
        [],
        `${actor.logic.id} rejected events`
      );
      witness.record(initial);

      for (const [index, item] of trace.entries()) {
        const { type } = item.event;
        const schema = actor.logic.schemas?.events?.[type];

        if (schema !== undefined) {
          witness.recordEvent(item.event);
          handled(item, index);
        }

        assert.ok(isMachineSnapshot(item.snapshot));
        assert.notEqual(
          item.snapshot.status,
          "error",
          `${actor.logic.id} errored`
        );
        witness.record(item.snapshot);
      }
    },
    /** Check a relayed event at receipt, before waiting for a state it might never reach. */
    awaitHandled: (type: EventFromLogic<M>["type"], ordinal = 0) =>
      Effect.callback<TransitionInspectionEvent>((resume) => {
        const listener = () => {
          let matched = 0;

          const index = trace.findIndex(({ event }) => {
            if (event.type !== type) {
              return false;
            }

            matched += 1;

            return matched === ordinal + 1;
          });

          const item = trace[index];

          if (item) {
            listeners.delete(listener);
            resume(
              Effect.sync(() => {
                handled(item, index);

                return item;
              })
            );
          }
        };

        listeners.add(listener);
        listener();

        return Effect.sync(() => {
          listeners.delete(listener);
        });
      }),
    close: () => {
      inspection.unsubscribe();
      rejected.unsubscribe();
    },
    send: (event: EventFromLogic<M>) =>
      Effect.gen(function* send() {
        const { type, ...payload } = event;
        const schema = actor.logic.schemas?.events?.[type];
        assert.ok(schema, `${actor.logic.id} has no external ${type} schema`);
        checkSchema(schema, payload, `${actor.logic.id} ${type}`);

        const before = actor.getSnapshot();
        const after = yield* sendAndAwait(actor, event);
        assert.notEqual(
          after,
          before,
          `${actor.logic.id} silently dropped ${type}`
        );

        return after;
      }),
    transitions: () => [...trace],
  };
};
