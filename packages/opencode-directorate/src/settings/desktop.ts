import { Effect, Predicate } from "effect";

import { backend, configure, SettingsError } from "#settings/configure-flow.ts";
import type { Dialogs } from "#settings/configure-flow.ts";
import type { Step, StepInput } from "#settings/rpc.ts";

export const nextDialog = Effect.fnUntraced(function* nextDialog({
  snapshot,
  answers,
}: StepInput) {
  let index = 0;
  let pending: Step | undefined;
  const pause = new SettingsError({ message: "Awaiting Desktop input" });

  const ask = (step: Step) =>
    Effect.suspend(() => {
      const answer = answers[index];
      index += 1;

      if (answer === undefined) {
        pending ??= step;

        return Effect.fail(pause);
      }

      return Effect.succeed(answer);
    });

  const dialogs: Dialogs = {
    path: (p) => p,
    alert: (o) =>
      Effect.asVoid(
        ask({ kind: "alert", title: o.title, body: o.description })
      ),
    toast: (o) =>
      Effect.asVoid(
        ask({
          kind: "toast",
          title: o.title ?? "The Directorate",
          body: o.description ?? "",
        })
      ),
    confirm: (o) =>
      Effect.map(
        ask({
          kind: "confirm",
          title: o.title,
          body: o.description ?? "",
          confirmLabel: o.confirm,
          cancelLabel: o.cancel,
        }),
        (a) => a === true
      ),
    prompt: (o) =>
      Effect.map(
        ask({
          kind: "prompt",
          title: o.title,
          body: o.description ?? "",
          initial: o.value ?? "",
        }),
        (a) => (Predicate.isString(a) ? a : undefined)
      ),
    select: (o) => {
      const enabled = o.options.filter((item) => item.disabled !== true);
      const current = enabled.findIndex((item) => item.value === o.current);

      return Effect.map(
        ask({
          kind: "select",
          title: o.title,
          value: current === -1 ? "" : String(current),
          options: enabled.map((item, i) => ({
            label: item.title,
            value: String(i),
            description: item.description ?? "",
            group: item.group ?? "",
          })),
        }),
        (a) => (Predicate.isString(a) ? enabled[Number(a)]?.value : undefined)
      );
    },
  };

  const preview = backend(Effect.succeed(snapshot), (input) => {
    pending = { kind: "save", input };

    return Effect.fail(pause);
  });

  return yield* configure(dialogs, preview).pipe(
    Effect.as<Step>({ kind: "done" }),
    Effect.catchIf(
      (e) => e === pause,
      () => Effect.succeed(pending ?? ({ kind: "done" } as const))
    )
  );
});
