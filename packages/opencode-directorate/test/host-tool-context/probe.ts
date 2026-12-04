import { Effect, Predicate } from "effect";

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
      hasCallID: Predicate.isString(context.id),
      hasMessageID: Predicate.isString(context.messageID),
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
