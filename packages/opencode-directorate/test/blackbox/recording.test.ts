import assert from "node:assert/strict";
import { test } from "node:test";

import { recording } from "./recording.ts";

test("the recorder preserves raw negative zero without rewriting serialized file text", () => {
  const trace = recording();
  const error = Object.assign(new Error("failed"), { number: -0 });

  const raw = {
    error,
    list: [-0, undefined, Infinity],
    nested: { value: -0 },
    omitted: undefined,
    serialized: JSON.stringify({ value: -0 }),
    wrapped: { toJSON: () => ({ value: -0 }) },
  };

  trace.observe("storage.write", "ship:fixture", raw);
  trace.observe("reply", "script", -0);
  trace.observe("reply", "script", raw.omitted);

  assert.deepEqual(
    trace.events.map(({ data }) => data),
    [
      {
        error: { message: "failed", name: "Error", number: -0 },
        list: [-0, null, null],
        nested: { value: -0 },
        serialized: '{"value":0}',
        wrapped: { value: -0 },
      },
      -0,
      null,
    ]
  );
});
