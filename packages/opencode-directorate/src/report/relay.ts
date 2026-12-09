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
import { directiveMarkers, withDirective } from "#report/relay-marker.ts";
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

const liaisonOf = (message: SessionContext["messages"][number]) =>
  Option.filter(
    decodeRelayedResult(message.metadata),
    ({ agent }) => agentNamed(agent) === Liaison
  ).pipe(Option.map(({ childID }) => childID));

const relayPorts = Effect.gen(function* relayPorts() {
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
      return Option.none<string>();
    }

    return yield* readReport(seal).pipe(
      Effect.option,
      beforeHookDeadline(`the Directive of ${seal}`)
    );
  });

  /** `text` with each marker the Liaison's result names replaced by that seal's filed Directive. */
  return (liaison: SessionId, text: string) =>
    Effect.reduce(
      directiveMarkers(text),
      () => text,
      (relayed, seal) =>
        filedBy(liaison, seal).pipe(
          Effect.map(
            Option.match({
              onNone: () => relayed,
              onSome: (directive) => withDirective(relayed, seal, directive),
            })
          )
        )
    );
});

/**
 * Relays each filed Directive a Liaison's result names by marker to the model reading it, verbatim from the
 * Directive's records, so no model types the Directive out on its way to the caller.
 */
export const registerDirectiveRelay = Effect.fnUntraced(
  function* registerDirectiveRelay() {
    const host = yield* Host;
    const expanded = yield* relayPorts;
    const { hook } = yield* bindHostAdapter<never>();

    const relay = Effect.fnUntraced(function* relay(event: SessionContext) {
      for (const [index, message] of event.messages.entries()) {
        const liaison = liaisonOf(message);

        if (Option.isNone(liaison) || !isUserMessage(message)) {
          continue;
        }

        const texts = yield* Effect.forEach(
          message.content,
          (part) =>
            isTextPart(part)
              ? expanded(liaison.value, part.text).pipe(
                  Effect.map((text) => (text === part.text ? undefined : text))
                )
              : Effect.undefined,
          { concurrency: 1 }
        );

        if (texts.every((text) => text === undefined)) {
          continue;
        }

        event.messages[index] = {
          ...message,
          content: message.content.map((part, i) => {
            const text = texts[i];

            return isTextPart(part) && text !== undefined
              ? { ...part, text }
              : part;
          }),
        };
      }
    });

    for (const kind of ["context", "compaction", "generate"] as const) {
      yield* host.session.hook(
        kind,
        hook(`${kind}DirectiveRelay`, function* relayDirectives(event) {
          yield* relay(event).pipe(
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
