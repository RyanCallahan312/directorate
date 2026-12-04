import { Session } from "@opencode/schema/session";
import { Effect, Predicate, Schema } from "effect";

export const sessionID = Session.ID.make("ses_witness");

/** Observe a tool's actual argument, not the schema or the host's registration. */
export const observeContext = Effect.fnUntraced(
  function* observeContext(context: {
    readonly agent: string;
    readonly id: string;
    readonly messageID: string;
    readonly sessionID: string;
    readonly progress?: (update: { status: string }) => Effect.Effect<void>;
    readonly tool?: { readonly call?: unknown };
  }) {
    const callable = Predicate.isFunction(context.progress);

    const progress = callable
      ? context.progress({ status: "witness" })
      : undefined;

    const effect = Effect.isEffect(progress);

    if (effect) {
      yield* progress;
    }

    return {
      agent: context.agent,
      hasCallID: Predicate.isString(context.id) && context.id.length > 0,
      hasMessageID:
        Predicate.isString(context.messageID) && context.messageID.length > 0,
      progress: {
        callable,
        returnsEffect: effect,
      },
      sessionID: context.sessionID,
      tool: {
        call: Predicate.isFunction(context.tool?.call),
        present: Predicate.isObject(context.tool),
      },
    };
  }
);

export const toolWitness = {
  description: "Records the input and context received by a registered tool",
  execute: (
    input: { readonly text?: string | undefined },
    context: Parameters<typeof observeContext>[0]
  ) =>
    observeContext(context).pipe(
      Effect.map((observed) => {
        const output = { ...observed, text: input.text ?? null };

        return { content: JSON.stringify(output), output };
      })
    ),
  input: Schema.Struct({ text: Schema.optional(Schema.String) }),
  name: "context_witness",
  options: { codemode: false },
  output: Schema.Json,
};

export const commandWitness = {
  description: "Witnesses command registration by bare name",
  execute: () => Effect.void,
  name: "context-witness",
};

export const recordSessionContext =
  (label: string, seen: string[]) => (event: { system: { text: string }[] }) =>
    Effect.sync(() => {
      seen.push(
        `${label}:context:${event.system.map(({ text }) => text).join(",")}`
      );
      event.system.push({ text: label });
    });

export const recordPermission =
  (label: string, seen: string[]) => (event: { message?: string }) =>
    Effect.sync(() => {
      seen.push(`${label}:permission:${event.message ?? ""}`);
      event.message = `${event.message ?? ""}/${label}`;
    });

interface Storage {
  get: (key: string) => Effect.Effect<Schema.Json | undefined>;
  remove: (key: string) => Effect.Effect<void>;
  scan: (options: {
    prefix: string;
    after?: string;
    limit?: number;
  }) => Effect.Effect<{
    readonly entries: readonly {
      key: string;
      value: Schema.Json | undefined;
    }[];
    readonly next?: string | undefined;
  }>;
  set: (key: string, value: Schema.Json) => Effect.Effect<void>;
}

export const writeStorage = Effect.fnUntraced(function* writeStorage(
  storage: Storage
) {
  yield* storage.set("ship:z", { value: "persisted" });
  yield* storage.set("ship:a", { value: "first" });
  yield* storage.set("unrelated", true);
  yield* storage.set("ship:removed", true);
  yield* storage.remove("ship:removed");
});

export const readStorage = Effect.fnUntraced(function* readStorage(
  storage: Storage
) {
  const first = yield* storage.scan({ prefix: "ship:", limit: 1 });

  const second = yield* storage.scan(
    first.next === undefined
      ? { prefix: "ship:", limit: 1 }
      : { after: first.next, prefix: "ship:", limit: 1 }
  );

  return {
    first: { entries: first.entries, next: first.next ?? null },
    removed: (yield* storage.get("ship:removed")) ?? null,
    second: { entries: second.entries, next: second.next ?? null },
    value: yield* storage.get("ship:z"),
  };
});

export const observeDefaultPagination = Effect.fnUntraced(
  function* observeDefaultPagination(storage: Storage) {
    const prefix = "pagination:";

    // Write in reverse order so the scan must sort before taking the first page.
    for (let index = 100; index >= 0; index -= 1) {
      const key = `${prefix}${String(index).padStart(3, "0")}`;
      yield* storage.set(key, index);
    }

    yield* storage.set("unrelated", true);

    const first = yield* storage.scan({ prefix });
    const pages = [first];

    if (first.next !== undefined) {
      pages.push(yield* storage.scan({ prefix, after: first.next }));
    }

    return pages.map(({ entries, next }) => ({
      size: entries.length,
      hasNext: next !== undefined,
      first: entries[0]?.key ?? null,
      last: entries.at(-1)?.key ?? null,
    }));
  }
);

interface InstructionEntries<E> {
  list: (input: {
    sessionID: Session.ID;
  }) => Effect.Effect<
    readonly { readonly key: string; readonly value: Schema.Json }[],
    E
  >;
  put: (input: {
    sessionID: Session.ID;
    key: string;
    value: string;
  }) => Effect.Effect<unknown, E>;
  remove: (input: {
    sessionID: Session.ID;
    key: string;
  }) => Effect.Effect<unknown, E>;
}

export const instructionRoundTrip = Effect.fnUntraced(
  function* instructionRoundTrip<E>(entries: InstructionEntries<E>) {
    const other = Session.ID.make("ses_other");
    const key = "directorate.witness";
    yield* entries.put({ sessionID, key, value: "initial" });
    yield* entries.put({ sessionID, key, value: "replacement" });
    yield* entries.put({ sessionID: other, key, value: "separate session" });

    const before = yield* entries.list({ sessionID });
    yield* entries.remove({ sessionID, key });

    return {
      after: yield* entries.list({ sessionID }),
      before,
      other: yield* entries.list({ sessionID: other }),
    };
  }
);
