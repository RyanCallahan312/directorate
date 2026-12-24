import type { SessionContext } from "@opencode/plugin/effect/session";
import { Effect, Option, Schema } from "effect";

import { agentNamed, Liaison } from "#agents/agent.ts";
import { SessionIdSchema } from "#platform/host-id.ts";
import type { SessionId } from "#platform/host-id.ts";
import {
  beforeHookDeadline,
  bindHostAdapter,
  Host,
  pastHookDeadline,
} from "#platform/platform.ts";
import { Records, ReportReader } from "#records/records.ts";
import { directiveMarkers, withDirectives } from "#report/relay-marker.ts";
import type { SealId } from "#seal/seal-id.ts";

const decodeRelayedResult = Schema.decodeUnknownOption(
  Schema.Struct({
    agent: Schema.String,
    childID: SessionIdSchema,
    source: Schema.Literal("subagent"),
  })
);

const isUserMessage = Schema.is(
  Schema.Struct({ role: Schema.Literal("user") })
);

const isTextPart = Schema.is(
  Schema.Struct({ text: Schema.String, type: Schema.Literal("text") })
);

type Message = SessionContext["messages"][number];

const liaisonOf = (message: Message) =>
  Option.filter(
    decodeRelayedResult(message.metadata),
    ({ agent }) => agentNamed(agent) === Liaison
  ).pipe(Option.map(({ childID }) => childID));

/** Each Liaison result relayed into `messages`, with the Liaison and the index of its message. */
const liaisonResults = (messages: SessionContext["messages"]) =>
  messages.flatMap((message, index) =>
    Option.match(liaisonOf(message), {
      onNone: () => [],
      onSome: (liaison) =>
        isUserMessage(message) ? [{ index, liaison, message }] : [],
    })
  );

const textOf = (part: Message["content"][number]) =>
  isTextPart(part) ? part.text : "";

/**
 * Replaces, in place, each marker a Liaison's relayed result names with the Directive that Liaison filed for its seal.
 * Each seal a Liaison's markers name is read once, and a marker with nothing filed by that Liaison stays a marker.
 */
export const directiveRelay = Effect.gen(function* directiveRelay() {
  const { find } = yield* Records;
  const { readReport } = yield* ReportReader;

  /** The Directive `seal` filed for the Liaison in `liaison`, read within the hook deadline. */
  const filedBy = Effect.fnUntraced(function* filedBy(
    liaison: SessionId,
    seal: SealId
  ) {
    const found = Option.getOrUndefined(
      yield* find(seal).pipe(
        Effect.option,
        beforeHookDeadline(`the seal ${seal}`)
      )
    );

    if (!found?.reportedAt || found.ownerSession !== liaison) {
      return Option.none<readonly [SealId, string]>();
    }

    const directive = yield* readReport(seal).pipe(
      beforeHookDeadline(`the Directive of ${seal}`)
    );

    return Option.some([seal, directive] as const);
  });

  const filedFor = Effect.fnUntraced(function* filedFor(
    liaison: SessionId,
    texts: readonly string[]
  ) {
    const seals = new Set(texts.flatMap(directiveMarkers));

    const filed = yield* Effect.forEach(
      seals,
      (seal) => filedBy(liaison, seal),
      {
        concurrency: 1,
      }
    );

    return new Map(filed.flatMap(Option.toArray));
  });

  return Effect.fnUntraced(function* relay(
    messages: SessionContext["messages"]
  ) {
    const results = liaisonResults(messages);

    const byLiaison = Map.groupBy(results, ({ liaison }) => liaison);

    const filed = new Map(
      yield* Effect.forEach(
        byLiaison,
        ([liaison, own]) =>
          filedFor(
            liaison,
            own.flatMap(({ message }) => message.content.map(textOf))
          ).pipe(Effect.map((directives) => [liaison, directives] as const)),
        { concurrency: 1 }
      )
    );

    for (const { index, liaison, message } of results) {
      const directives = filed.get(liaison);

      if (!(directives !== undefined && directives.size > 0)) {
        continue;
      }

      const content = message.content.map((part) => {
        if (!isTextPart(part)) {
          return part;
        }

        const text = withDirectives(part.text, directives);

        return text === part.text ? part : { ...part, text };
      });

      if (content.some((part, i) => part !== message.content[i])) {
        messages[index] = { ...message, content };
      }
    }
  });
}).pipe(Effect.withSpan("Directorate.directiveRelay"));

/**
 * Relays each filed Directive a Liaison's result names by marker to the model reading it, verbatim from the
 * Directive's records, so no model types the Directive out on its way to the caller.
 */
export const registerDirectiveRelay = Effect.fnUntraced(
  function* registerDirectiveRelay() {
    const host = yield* Host;
    const relay = yield* directiveRelay;
    const { hook } = yield* bindHostAdapter<never>();

    for (const kind of ["context", "compaction", "generate"] as const) {
      yield* host.session.hook(
        kind,
        hook(`${kind}DirectiveRelay`, function* relayDirectives(event) {
          yield* relay(event.messages).pipe(
            pastHookDeadline(
              undefined,
              "the caller reads the Directive's marker"
            )
          );
        })
      );
    }
  }
);
