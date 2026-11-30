import type { SessionInbox } from "@opencode/schema/session-inbox";
import { Predicate } from "effect";

import type { Recording } from "./recording.ts";
import type { TraceValue } from "./trace.ts";
import { field } from "./world.ts";

interface Command {
  readonly name: string;
  readonly sessionID: string;
  readonly text: string;
  readonly delivery?: SessionInbox.Delivery;
}

const observedRequest = (data: TraceValue) => {
  const stored = field(data, "visibleShip");

  if (
    field(stored, "id") === field(field(data, "metadata"), "shipID") &&
    field(field(stored, "inbox"), "id") === field(data, "id")
  ) {
    return field(stored, "request");
  }
};

export const shipWitnesses = (trace: Recording) => {
  const calls: (Command & { step: number; launch: number; resume: boolean })[] =
    [];

  const open = (step: number, command: Command) => {
    const text = command.text.trim().toLowerCase();

    if (
      command.name === "directorate-ship" &&
      !/^(?:(?:status|pause|stop)$|forget(?:\s|$)|--recheck(?:[\s=]|$))/u.test(
        text
      )
    ) {
      calls.push({
        ...command,
        launch: trace.events.length,
        resume: text === "resume",
        step,
      });
    }
  };

  const measure = () => {
    const replies = new Map(
      trace.events
        .filter(
          ({ kind, data }) =>
            kind === "reply" && field(data, "domain") === "command"
        )
        .map((event) => [event.step, event])
    );

    const success = (step: number) =>
      Predicate.hasProperty(replies.get(step)?.data, "value");

    const intents = new Map<string, number>();
    const witnessed = new Map<number, string>();

    const attribute = (data: TraceValue, key: string, began: number) => {
      const session = field(data, "sessionID");
      const delivery = field(data, "delivery") ?? "queue";
      const request = observedRequest(data);

      const compatible = calls.filter(
        (call) =>
          call.launch <= began &&
          call.sessionID === session &&
          (call.delivery ?? "queue") === delivery &&
          (call.resume || request === undefined || call.text === request)
      );

      // Use the public call windows at the exact-ID intent, not who's awaiting
      // a reply when the actor later reaches the host prompt.
      const live = compatible.filter(
        ({ step }) => (replies.get(step)?.order ?? Infinity) >= began
      );

      // A premature success may even predate its intent. Keep its real reply
      // as the answer endpoint; the comparator checks the original order.
      const matches = live.length
        ? live
        : compatible.filter(
            ({ step }) => success(step) && !witnessed.has(step)
          );

      const [call] = matches;

      if (matches.length !== 1 || !call) {
        const detail = matches.length ? "ambiguous" : "unattributed";

        throw new Error(
          `Ship witness ${detail}: ${key}; command steps ${matches.map(({ step }) => step).join(", ")}`
        );
      }

      const prior = witnessed.get(call.step);

      if (prior !== undefined && prior !== key) {
        throw new Error(
          `Ship witness ambiguous: multiple manual sends at command step ${call.step}`
        );
      }

      witnessed.set(call.step, key);
    };

    for (const event of trace.events) {
      const [edge] = event.causal ?? [];

      if (
        event.kind === "storage.write" &&
        edge?.phase === "intent" &&
        !intents.has(edge.key)
      ) {
        intents.set(edge.key, event.order);
      }

      if (
        event.kind === "inbox.attempt" &&
        field(event.data, "method") === "prompt" &&
        edge?.phase === "attempt"
      ) {
        attribute(event.data, edge.key, intents.get(edge.key) ?? event.order);
      }
    }

    for (const { resume, step } of calls) {
      const reply = replies.get(step);

      if (reply && success(step)) {
        const key = witnessed.get(step);

        if (key !== undefined) {
          trace.events[reply.order] = {
            ...reply,
            causal: [{ key, phase: "answer" }],
          };
        } else if (!resume) {
          throw new Error(
            `Ship witness missing: successful start at command step ${step} had no manual send`
          );
        }
      }
    }
  };

  return { measure, open };
};
