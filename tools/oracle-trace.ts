import { isDeepStrictEqual } from "node:util";

import { generatedMessage } from "../packages/opencode-directorate/test/blackbox/recording.ts";
import type { Script } from "../packages/opencode-directorate/test/blackbox/script.ts";
import type {
  FreshId,
  RawEvent,
  RawTrace,
  TraceValue,
} from "../packages/opencode-directorate/test/blackbox/trace.ts";
import {
  decodeReceipt,
  isShipIntent,
  isShipStorage,
} from "../packages/opencode-directorate/tools/oracle-schema.ts";

export { decodeRawTrace } from "../packages/opencode-directorate/tools/oracle-schema.ts";

const shipIntentId = (value: TraceValue | undefined) => {
  if (!isShipIntent(value) || !generatedMessage(value.inbox.id)) {
    return;
  }

  const issues = value.inbox.continuation
    ? value.admitting === true && value.status === "waiting"
    : value.status === "paused" &&
      value.reason === "Could not send the ship prompt.";

  return issues ? value.inbox.id : undefined;
};

// shortcut: only successful Ship writes prove reuse; extend when other producers have raw issuance witnesses.
const shipIssuances = (trace: RawTrace) => {
  const stored = new Map<string, TraceValue>();
  const counts = new Map<string, number>();
  const claims: FreshId[] = [];
  const events = new Map<string, RawEvent>();

  for (const event of trace.events) {
    if (!event.subject.startsWith("ship:")) {
      continue;
    }

    if (event.kind === "storage.error") {
      return;
    }

    if (event.kind !== "storage.write" && event.kind !== "storage.remove") {
      continue;
    }

    const { data } = event;

    if (!isShipStorage(data)) {
      return;
    }

    const { key, value, previous } = data;

    if (
      key !== event.subject &&
      event.subject === key.replace(/^ship-attach:/u, "ship:")
    ) {
      continue;
    }

    if (
      key !== event.subject ||
      (event.kind === "storage.write") !== (value !== undefined) ||
      !isDeepStrictEqual(previous, stored.get(key))
    ) {
      return;
    }

    if (value === undefined) {
      stored.delete(key);
      continue;
    }

    stored.set(key, value);
    const id = shipIntentId(value);

    if (id !== undefined && id !== shipIntentId(previous)) {
      const count = counts.get(key) ?? 0;
      const origin = `prompt:${key.slice("ship:".length)}:${count}`;

      counts.set(key, count + 1);
      claims.push({ kind: "ship-message", origin, value: id });
      events.set(origin, event);
    }
  }

  if (
    isDeepStrictEqual(
      claims,
      trace.freshIds.filter(({ kind }) => kind === "ship-message")
    )
  ) {
    return events;
  }
};

export const observedShipReuse = (base: RawTrace, candidate: RawTrace) => {
  const before = shipIssuances(base);
  const after = shipIssuances(candidate);

  if (before === undefined || after === undefined) {
    return;
  }

  const shipValues = new Map<string | number, string>();
  const unique: FreshId[] = [];
  let reuse;

  for (const id of candidate.freshIds) {
    const first =
      id.kind === "ship-message" ? shipValues.get(id.value) : undefined;

    if (first === undefined) {
      if (id.kind === "ship-message") {
        shipValues.set(id.value, id.origin);
      }

      unique.push(id);
      continue;
    }

    const baseline = before.get(id.origin);
    const repeated = after.get(id.origin);

    if (
      !before.has(first) ||
      baseline === undefined ||
      repeated === undefined
    ) {
      return;
    }

    reuse ??= {
      base: baseline,
      candidate: repeated,
      reason: `candidate: reused a raw Ship message ID at ${first} and ${id.origin}`,
      step: repeated.step,
      subject: repeated.subject,
    };
  }

  return reuse === undefined ? undefined : { reuse, unique };
};

const call = new Set(["command", "hook", "rpc", "tool"]);

const collect = (script: Script, trace: RawTrace) => {
  let lastOrder = -1;

  const barriers: number[] = [];
  const receipts: RawEvent[] = [];
  const replies = new Map<number, number[]>();
  const fresh = new Set(trace.freshIds.map(({ value }) => value));

  for (const event of trace.events) {
    const step = script.steps[event.step];

    if (event.order <= lastOrder || step === undefined) {
      throw new Error(
        `Malformed observation at step ${event.step}, order ${event.order}`
      );
    }

    lastOrder = event.order;

    if (event.kind === "barrier") {
      barriers.push(event.step);
    } else if (event.kind === "step") {
      const receipt = decodeReceipt(event.data);
      const task = "task" in step ? step.task : undefined;
      const action = step.op === "inboxSettle" ? step.action : undefined;

      if (
        receipt.op !== step.op ||
        receipt.task !== task ||
        receipt.action !== action
      ) {
        throw new Error(
          `Receipt does not match ${step.op} at step ${event.step}`
        );
      }

      receipts.push(event);
    } else if (event.kind === "reply") {
      const orders = replies.get(event.step) ?? [];

      orders.push(event.order);
      replies.set(event.step, orders);
    }

    if (event.filing !== undefined && fresh.has(event.filing.id)) {
      throw new Error(
        `Derived filing notice marked fresh at step ${event.step}`
      );
    }
  }

  return { barriers, receipts, replies };
};

const repliedBefore = (
  reply: number | undefined,
  receipt: RawEvent | undefined
) => reply !== undefined && receipt !== undefined && reply < receipt.order;

const validateOutcomes = (
  script: Script,
  { receipts, replies }: ReturnType<typeof collect>
) => {
  if (
    receipts.length !== script.steps.length ||
    receipts.some(({ step }, index) => step !== index)
  ) {
    throw new Error(
      `Missing, duplicated, or out-of-order step receipts: ${receipts.map(({ step }) => step)}`
    );
  }

  const tasks = new Map<string, number>();

  for (const [index, step] of script.steps.entries()) {
    const task = "task" in step ? step.task : undefined;

    if (step.op === "join") {
      const launch = tasks.get(step.task);
      const [reply] = launch === undefined ? [] : (replies.get(launch) ?? []);
      const receipt = receipts[index];

      if (!repliedBefore(reply, receipt)) {
        throw new Error(
          `Join ${step.task} did not observe a completed outcome at step ${index}`
        );
      }

      tasks.delete(step.task);
    } else {
      const outcomes = replies.get(index);

      if ((call.has(step.op) || task !== undefined) && outcomes?.length !== 1) {
        throw new Error(
          `Expected one completed ${step.op} outcome at step ${index}`
        );
      }

      if (task === undefined) {
        const reply = outcomes?.at(-1);

        if (reply !== undefined && !repliedBefore(reply, receipts[index])) {
          throw new Error(
            `Awaited ${step.op} replied after its completion receipt at step ${index}`
          );
        }
      } else {
        if (tasks.has(task)) {
          throw new Error(`Duplicate incomplete task ${task} at step ${index}`);
        }

        tasks.set(task, index);
      }
    }
  }

  if (tasks.size > 0) {
    throw new Error(
      `Script left unjoined tasks: ${[...tasks.keys()].join(", ")}`
    );
  }
};

/** A complete child result must correspond to the executed input, not another (or empty) trace. */
export const validateCompletion = (script: Script, trace: RawTrace) => {
  const evidence = collect(script, trace);
  const { barriers } = evidence;

  const expected = script.steps.flatMap(({ op }, step) =>
    op === "barrier" ? [step] : []
  );

  if (
    expected.length !== barriers.length ||
    expected.some((step, index) => barriers[index] !== step)
  ) {
    throw new Error(
      `Missing or unexpected script barriers: expected ${expected}, received ${barriers}`
    );
  }

  const filing = script.steps.find((step) => step.op === "seedStored");
  const at = filing === undefined ? undefined : "2026-01-01T00:00:00.000Z";

  if (
    filing?.seal !== trace.filingReplay?.seal ||
    at !== trace.filingReplay?.at
  ) {
    throw new Error(
      "Filing replay witness does not match the seeded raw seal and time"
    );
  }

  validateOutcomes(script, evidence);
};
