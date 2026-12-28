import { afterEach, test } from "bun:test";
import assert from "node:assert/strict";

import { Schema } from "effect";

import { verifyLogs } from "./logs.ts";
import { captureSurface, captureToolInput } from "./surface.ts";

afterEach(verifyLogs);

const Entries = Schema.Array(Schema.Json);

const SurfaceSchema = Schema.Struct({
  agents: Entries,
  commands: Entries,
  hooks: Schema.Array(Schema.String),
  rpcs: Schema.Array(
    Schema.Struct({
      handlers: Schema.Array(Schema.String),
      id: Schema.String,
      methods: Schema.Array(Schema.String),
    })
  ),
  skills: Entries,
  subscriptions: Schema.Array(
    Schema.Union([Schema.Literal("*"), Schema.Array(Schema.String)])
  ),
  tools: Entries,
});

const decodeSurface = Schema.decodeUnknownSync(SurfaceSchema);

const stored = decodeSurface(
  await Bun.file(new URL("stored/surface.json", import.meta.url)).json()
);

const isNamed = Schema.is(Schema.Struct({ name: Schema.String }));

type NamedEntry = Schema.Json & { readonly name: string };

const check = (
  found: string[],
  title: string,
  actual: Schema.Json,
  expected: Schema.Json
) => {
  try {
    assert.deepEqual(actual, expected);
  } catch (error) {
    found.push(`${title}\n${String(error)}`);
  }
};

/** Report additions, removals, and duplicates individually, not as a diff of the entire name list. */
const namedDifferences = (
  category: string,
  expected: readonly NamedEntry[],
  actual: readonly NamedEntry[],
  ordered = false
) => {
  const found: string[] = [];
  const before = new Map(expected.map((entry) => [entry.name, entry]));
  const after = new Map<string, NamedEntry>();

  for (const entry of actual) {
    if (after.has(entry.name)) {
      found.push(`${category} ${entry.name}: duplicate registration`);
    } else {
      after.set(entry.name, entry);
    }
  }

  for (const [name, entry] of after) {
    const prior = before.get(name);

    if (prior === undefined) {
      found.push(`${category} ${name}: added`);
    } else {
      check(found, `${category} ${name}`, entry, prior);
    }
  }

  for (const name of before.keys()) {
    if (!after.has(name)) {
      found.push(`${category} ${name}: removed`);
    }
  }

  if (ordered) {
    check(
      found,
      `${category}: order of existing entries`,
      [...after.keys()].filter((name) => before.has(name)),
      [...before.keys()].filter((name) => after.has(name))
    );
  }

  return found;
};

type Surface = typeof SurfaceSchema.Type;

const rpcEntries = (rpcs: Surface["rpcs"]) =>
  rpcs.map(({ handlers, id, methods }) => ({
    handlers: handlers.toSorted(),
    methods: methods.toSorted(),
    name: id,
  }));

const subscriptionKeys = (subscriptions: Surface["subscriptions"]) =>
  subscriptions
    .map((types) => JSON.stringify(types === "*" ? types : types.toSorted()))
    .toSorted();

const differences = (expected: Surface, actual: Surface) => {
  const found = [
    ...namedDifferences(
      "rpcs",
      rpcEntries(expected.rpcs),
      rpcEntries(actual.rpcs)
    ),
  ];

  for (const category of ["tools", "commands", "agents", "skills"] as const) {
    const before = expected[category];
    const after = actual[category];

    assert.ok(
      before.every(isNamed) && after.every(isNamed),
      `${category}: missing name`
    );
    // Tool order is part of the prompt prefix. Other names are independent.
    found.push(
      ...namedDifferences(category, before, after, category === "tools")
    );
  }

  // Compare hook counts without equating registration order across different hooks with execution order.
  // plugin-lifecycle/plugin-root.test.ts invokes the two session.context handlers to check their order.
  check(found, "hooks", actual.hooks.toSorted(), expected.hooks.toSorted());
  check(
    found,
    "subscriptions",
    subscriptionKeys(actual.subscriptions),
    subscriptionKeys(expected.subscriptions)
  );

  return found;
};

test("the host-facing surface matches test/stored/surface.json", async () => {
  const found = differences(stored, decodeSurface(await captureSurface()));

  if (found.length > 0) {
    assert.fail(`\n${found.join("\n\n")}`);
  }
});

test("the registered seal input accepts scoped diffs and rejects null or escaping selection filters", async () => {
  const input = await captureToolInput("directorate_seal");
  assert.ok(input);
  const decode = Schema.decodeUnknownSync(input);
  assert.deepEqual(decode({}), {});

  const scope = {
    plan: true,
    scope: "unstaged",
    paths: ["src"],
    exclude: ["src/lib"],
    includeUntracked: true,
  };

  assert.deepEqual(decode(scope), scope);

  for (const key of Object.keys(scope)) {
    assert.throws(() => decode({ [key]: null }));
  }

  assert.throws(() => decode({ exclude: ["../outside"] }));
  assert.throws(() =>
    decode({ target: { kind: "range", paths: ["/absolute"] } })
  );
  const jsonObject = Schema.decodeUnknownSync(Schema.JsonObject);

  const properties = jsonObject(
    Schema.toJsonSchemaDocument(input).schema["properties"]
  );

  assert.equal(jsonObject(properties["plan"])["type"], "boolean");
  assert.equal(jsonObject(properties["includeUntracked"])["type"], "boolean");
  assert.equal(jsonObject(properties["exclude"])["type"], "array");
});

test("directorate_export_list accepts an omitted before cursor and rejects null", async () => {
  const input = await captureToolInput("directorate_export_list");
  assert.ok(input, "directorate_export_list is registered");

  const decode = Schema.decodeUnknownSync(input);
  const cursor = { before: "directorate-20260301100000-123abc" };

  assert.deepEqual(decode({}), {});
  assert.deepEqual(decode(cursor), cursor);
  assert.throws(
    () => decode({ before: null }),
    /Expected string.*\["before"\]/su
  );

  const { schema } = Schema.toJsonSchemaDocument(input);
  const jsonObject = Schema.decodeUnknownSync(Schema.JsonObject);
  const before = jsonObject(jsonObject(schema["properties"])["before"]);
  assert.equal(before["type"], "string", "the wire cursor excludes null");
  const { required } = schema;

  assert.ok(
    !(Array.isArray(required) && required.includes("before")),
    "the wire cursor can be omitted"
  );
});

test("the registered partition and return schemas reject invalid selectors and empty searches", async () => {
  const diff = await captureToolInput("directorate_diff");
  const handoff = await captureToolInput("directorate_ledger_return");
  assert.ok(diff && handoff);
  const page = Schema.decodeUnknownSync(diff);
  const jsonObject = Schema.decodeUnknownSync(Schema.JsonObject);

  const fields = jsonObject(
    Schema.toJsonSchemaDocument(diff).schema["properties"]
  );

  assert.equal(jsonObject(fields["partition"])["minimum"], 1);
  assert.deepEqual(page({ seal: "s" }), { seal: "s" });

  for (const partition of [null, 0, -1, 1.25]) {
    assert.throws(() => page({ seal: "s", partition }));
  }

  const decode = Schema.decodeUnknownSync(handoff);
  const batch = { call: "round", seal: "s", unreached: ["F1"] };
  assert.deepEqual(decode(batch), batch);
  assert.throws(() => decode({ ...batch, needs: null }));
  assert.throws(() =>
    decode({
      ...batch,
      needs: [
        {
          id: "F2",
          checked: "  ",
          evidence: [],
          missing: "x",
          source: "external",
          next: "y",
        },
      ],
    })
  );
});

test("an added tool has a focused surface diff", () => {
  const before = { ...stored, tools: [{ name: "existing_tool" }] };

  const candidate = {
    ...before,
    tools: [
      { description: "Inspect the queue", name: "added_tool" },
      ...before.tools,
    ],
  };

  assert.deepEqual(differences(before, candidate), ["tools added_tool: added"]);
});

test("independent hook order and JSON key order do not change the surface", () => {
  const candidate = {
    ...stored,
    commands: stored.commands.toReversed(),
    hooks: stored.hooks.toReversed(),
    tools: stored.tools.map((tool) =>
      isNamed(tool)
        ? Object.fromEntries(Object.entries(tool).toReversed())
        : tool
    ),
  };

  assert.deepEqual(differences(stored, candidate), []);
});
