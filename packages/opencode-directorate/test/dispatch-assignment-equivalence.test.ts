import assert from "node:assert/strict";
import { test } from "node:test";

import { DateTime, Option, Schema } from "effect";

import { SeatAgent } from "../src/feature/agents/agent.ts";
import {
  decodeAssignment,
  registeredRun,
} from "../src/feature/dispatch/assignment.ts";
import {
  Dispatch,
  openSeat,
  seatName,
} from "../src/feature/dispatch/lifecycle.ts";
import { CallIdSchema, SessionIdSchema } from "../src/platform/host-id.ts";
import type { Seal } from "../src/seal/record.ts";
import { Region } from "../src/seal/region.ts";
import { bareSeal } from "./fixtures.ts";

const call = CallIdSchema.make("equivalence");
const sessionID = SessionIdSchema.make("ses_panel");
const startedAt = DateTime.makeUnsafe(1650);

const previous = (
  assignment: {
    agent: Dispatch["agent"];
    description?: string;
    model?: string;
    prompt?: string;
    sessionID?: typeof sessionID;
  },
  seal: Seal,
  waited: boolean
) => {
  const prior = assignment.sessionID
    ? seal.children.findLast((c) => c.session === assignment.sessionID)
    : undefined;

  if (assignment.sessionID) {
    return new Dispatch({
      agent: assignment.agent,
      call,
      description: assignment.description ?? prior?.description,
      followUp: {},
      model: assignment.model ?? prior?.model,
      prompt: assignment.prompt ?? "",
      session: assignment.sessionID,
      startedAt,
      status: "launching",
    });
  }

  const model =
    waited && SeatAgent.is(assignment.agent) && !assignment.model
      ? openSeat(seal)
      : undefined;

  return new Dispatch({
    agent: assignment.agent,
    call,
    description: model
      ? `${assignment.description ?? SeatAgent.title} · ${seatName(model)}`
      : assignment.description,
    model: model ?? assignment.model,
    prompt: assignment.prompt ?? "",
    startedAt,
    status: "launching",
  });
};

const panel = ["p/first#variant", "p/next"];

const region = Region.make({
  file: "src/a.ts",
  id: "R1",
  newEnd: 4,
  newStart: 1,
  patchEnd: 4,
  patchStart: 1,
  readBy: [sessionID],
});

const encode = Schema.encodeSync(Dispatch);

test("launch assignment equivalence over 10,000 fixed-seed admitted seals", () => {
  let seed = 2_995_774_726n;

  const sample = () => {
    seed = (seed * 1_664_525n + 1_013_904_223n) % 4_294_967_296n;

    return Number(seed / 131_072n);
  };

  for (let i = 0; i < 10_000; i += 1) {
    const prior = new Dispatch({
      agent: "directorate_seat",
      call: CallIdSchema.make("prior"),
      description: `prior ${i}`,
      model: panel[0],
      prompt: "",
      session: sessionID,
      startedAt,
      status: sample() % 2 ? "completed" : "running",
    });

    const seal = bareSeal({
      children: sample() % 3 ? [prior] : [],
      panel,
      regions: sample() % 3 ? [region] : [],
    });

    const input = {
      agent: sample() % 3 ? "directorate_seat" : "directorate_auditor",
      ...(sample() % 3 && { description: sample() % 3 ? `title ${i}` : "" }),
      ...(sample() % 3 && { model: sample() % 3 ? "exact/model" : "" }),
      ...(sample() % 3 && { prompt: `prompt ${i}` }),
      ...(sample() % 2 && { sessionID }),
    } as const;

    const parsed = decodeAssignment(input);
    assert.ok(Option.isSome(parsed));

    for (const waited of [false, true]) {
      assert.deepEqual(
        encode(registeredRun(parsed.value, call, startedAt, seal, waited)),
        encode(previous(input, seal, waited)),
        `case ${i}, waited=${waited}`
      );
    }
  }
});
