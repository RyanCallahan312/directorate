import type { Script } from "../packages/opencode-directorate/test/blackbox/script.ts";
import type {
  RawEvent,
  RawTrace,
} from "../packages/opencode-directorate/test/blackbox/trace.ts";
import { decodeReceipt } from "../packages/opencode-directorate/tools/oracle-schema.ts";

export { decodeRawTrace } from "../packages/opencode-directorate/tools/oracle-schema.ts";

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
