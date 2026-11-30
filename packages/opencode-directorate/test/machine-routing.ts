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

export const coverage = (machine: AnyStateMachine) => {
  const seen = new Set<string>();
  const received = new Set<string>();
  const snapshots = new Set<AnyMachineSnapshot>();

  return {
    assertComplete: () => {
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

      assert.deepEqual(
        leaves(machine.root).filter((leaf) => !seen.has(leaf)),
        [],
        `${machine.id}: unwitnessed leaves`
      );
      assert.deepEqual(
        Object.keys(machine.schemas?.events ?? {}).filter(
          (event) => !received.has(event)
        ),
        [],
        `${machine.id}: unwitnessed external event types`
      );
    },
    /** Call only alongside a witness for the independent live outcome. */
    edge: (
      steps: readonly (readonly [
        unknown,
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
      seen.add(source);
      seen.add(target);
    },
    record: (snapshot: AnyMachineSnapshot) => {
      snapshots.add(snapshot);

      for (const node of snapshot.nodes) {
        seen.add(node.path.join("."));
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

  const inspection = actor.inspect((item) => {
    if (
      item.type === "@xstate.transition" &&
      Predicate.hasProperty(item.actorRef, "address") &&
      item.actorRef.address === actor.address
    ) {
      trace.push(item);
    }
  });

  const rejected = actor.system.onRejectedEvent((letter: EventRejection) =>
    letters.push(letter)
  );

  return {
    assertNoRejections: () => {
      assert.deepEqual(letters, [], `${actor.logic.id} rejected events`);
      witness.record(initial);
      let previous: unknown = initial;

      for (const item of trace) {
        const { type } = item.event;
        const schema = actor.logic.schemas?.events?.[type];

        if (schema !== undefined) {
          witness.recordEvent(item.event);
          assert.ok(
            item.snapshot !== previous || item.actions.length > 0,
            `${actor.logic.id} silently dropped ${type}`
          );
        }

        assert.ok(isMachineSnapshot(item.snapshot));
        assert.notEqual(
          item.snapshot.status,
          "error",
          `${actor.logic.id} errored`
        );
        previous = item.snapshot;
        witness.record(item.snapshot);
      }
    },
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
