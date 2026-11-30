import assert from "node:assert/strict";
import { test } from "node:test";

import { compareTraces } from "./compare.ts";
import type { RawEvent, RawTrace, TraceValue } from "./trace.ts";

type Observation = Omit<RawEvent, "order">;

const event = (
  kind: string,
  step: number,
  subject: string,
  data: TraceValue = null
): Observation => ({
  data,
  kind,
  step,
  subject,
});

const barrier = event("barrier", 5, "script");
const reply = event("reply", 4, "tool:seal", { content: [] });
const write = event("write", 2, "ship:sesOne", { progress: "submitting" });
const call = event("host-call", 3, "session:sesTwo", { session: "sesTwo" });

const trace = (...observations: Observation[]): RawTrace => ({
  deadLetters: 0,
  events: observations.map((observation, order) => ({ ...observation, order })),
  freshIds: [],
  roots: {},
});

test("independent aggregates commute, but not across a barrier or within an aggregate", () => {
  const writeAgain = { ...write, data: { progress: "waiting" } };
  const base = trace(write, call, writeAgain, reply, barrier);
  assert.equal(
    compareTraces(base, trace(call, write, writeAgain, reply, barrier)),
    undefined
  );
  assert.match(
    compareTraces(base, trace(call, writeAgain, write, reply, barrier))
      ?.reason ?? "",
    /ordered/u
  );
  assert.match(
    compareTraces(base, trace(write, writeAgain, reply, barrier, call))
      ?.reason ?? "",
    /ordered/u
  );
  assert.match(
    compareTraces(base, trace(write, call, writeAgain, reply))?.reason ?? "",
    /boundary/u
  );
});

test("host data and every step outcome are compared without collapsing absent, empty, or repeated replies", () => {
  const base = trace(write, reply, barrier);

  const variants = [
    trace({ ...write, data: { progress: "waiting" } }, reply, barrier),
    trace(write, { ...reply, data: { content: ["different"] } }, barrier),
    trace(write, { ...reply, data: {} }, barrier),
    trace(write, { ...reply, data: null }, barrier),
    trace(write, barrier),
    trace(write, reply, reply, barrier),
    trace(write, { ...reply, step: 3 }, barrier),
  ];

  for (const variant of variants) {
    const difference = compareTraces(base, variant);
    assert.match(difference?.reason ?? "", /ordered/u);
    assert.equal(difference?.barrier, 0);
    assert.ok(difference?.base || difference?.candidate);
  }
});

const identities = (
  first: string,
  second: string,
  seal: string,
  pid: number,
  state: string,
  leftover = second
): RawTrace => ({
  ...trace(
    event("write", 1, `review:${seal}`, {
      content: `${state}/${seal}/seal.json`,
      first,
    }),
    event("storage.write", 1, "ship:sesOne", {
      key: "ship:sesOne",
      value: { pid },
    }),
    event("admission-attempt", 2, "session:sesOne", { id: second }),
    event("reply", 3, "tool:details", {
      content: `Opened ${seal}; message ${leftover}`,
    }),
    barrier
  ),
  freshIds: [
    { kind: "ship-message", origin: "ship:sesOne:submit/1", value: first },
    { kind: "ship-message", origin: "ship:sesOne:submit/2", value: second },
    { kind: "seal", origin: "open:1", value: seal },
    { kind: "pid", origin: "process", value: pid },
  ],
  roots: { STATE: state },
});

test("fresh identities map consistently through aggregate subjects, paths, host data and prose", () => {
  const base = identities(
    "msg_one",
    "msg_two",
    "directorate-20260918112233-aaaaaa",
    10,
    "/tmp/a"
  );

  const candidate = identities(
    "msg_new1",
    "msg_new2",
    "directorate-20260918112233-bbbbbb",
    11,
    "/tmp/b"
  );

  assert.equal(
    compareTraces(base, {
      ...candidate,
      freshIds: candidate.freshIds.toReversed(),
    }),
    undefined
  );

  const changedDate = identities(
    "msg_new1",
    "msg_new2",
    "directorate-20260918112234-bbbbbb",
    11,
    "/tmp/b"
  );

  assert.ok(
    compareTraces(base, changedDate),
    "seal creation time is not random"
  );
});

test("a reused ID or a mismatched occurrence does not pass as fresh", () => {
  const base = identities(
    "msg_one",
    "msg_two",
    "directorate-20260918112233-aaaaaa",
    10,
    "/tmp/a"
  );

  const reused = identities(
    "msg_new1",
    "msg_new1",
    "directorate-20260918112233-bbbbbb",
    11,
    "/tmp/b"
  );

  assert.match(compareTraces(base, reused)?.reason ?? "", /duplicate/u);
  assert.ok(
    compareTraces(base, {
      ...reused,
      freshIds: reused.freshIds.filter((id) => !id.origin.endsWith("/2")),
    })
  );

  const inconsistent = identities(
    "msg_new1",
    "msg_new2",
    "directorate-20260918112233-bbbbbb",
    11,
    "/tmp/b",
    "msg_new1"
  );

  assert.equal(compareTraces(base, inconsistent)?.step, 3);
});

const pathTrace = (state: string, path: string): RawTrace => ({
  ...trace(event("write", 1, "review:old", { path }), barrier),
  roots: { STATE: state },
});

test("unlisted roots and lookalike prefixes are literal", () => {
  assert.ok(
    compareTraces(
      pathTrace("/tmp/a", "/tmp/other/new"),
      pathTrace("/tmp/b", "/tmp/other/old")
    )
  );
  assert.ok(
    compareTraces(
      pathTrace("/tmp/a", "/tmp/ab/f"),
      pathTrace("/tmp/b", "/tmp/bb/f")
    )
  );
  assert.ok(
    compareTraces(
      pathTrace("/tmp/a", "/vendor/tmp/a/f"),
      pathTrace("/tmp/b", "/vendor/tmp/b/f")
    )
  );
});

test("literal text cannot impersonate an identity marker", () => {
  const tagged = {
    ...trace(event("reply", 1, "tool:details", "msg_created"), barrier),
    freshIds: [{ kind: "review-wake", origin: "wake:1", value: "msg_created" }],
  } satisfies RawTrace;

  const literal = trace(
    event("reply", 1, "tool:details", '["",["review-wake","wake:1"],""]'),
    barrier
  );

  assert.equal(
    compareTraces(tagged, { ...literal, freshIds: tagged.freshIds })?.step,
    1
  );
});

test("intent-before-attempt and durable-commit-before-answer hold across subjects and barriers", () => {
  const intent = {
    ...write,
    causal: [{ key: "submission:sesOne:2", phase: "intent" }],
  } satisfies Observation;

  const attempt = {
    ...call,
    causal: [{ key: "submission:sesOne:2", phase: "attempt" }],
  } satisfies Observation;

  const commit = {
    ...event("rename", 3, "review:seal"),
    causal: [{ key: "request:4", phase: "commit" }],
  } satisfies Observation;

  const answer = {
    ...reply,
    causal: [{ key: "request:4", phase: "answer" }],
  } satisfies Observation;

  const base = trace(intent, attempt, commit, answer, barrier);
  assert.equal(
    compareTraces(base, trace(commit, intent, attempt, answer, barrier)),
    undefined
  );
  assert.equal(
    compareTraces(
      trace(intent, barrier, attempt),
      trace(intent, barrier, attempt)
    ),
    undefined
  );
  assert.match(
    compareTraces(base, trace(attempt, intent, commit, answer, barrier))
      ?.reason ?? "",
    /intent before admission/u
  );
  assert.match(
    compareTraces(base, trace(intent, attempt, answer, commit, barrier))
      ?.reason ?? "",
    /commit before answer/u
  );
});

test("a completed publication cannot cover an early reply on the same resource", () => {
  for (const key of ["seal:directorate-fixed", "export:/fixed.zip"]) {
    const commit = {
      ...event("rename", 1, "file"),
      causal: [{ key, phase: "commit" }],
    } satisfies Observation;

    const answer = {
      ...reply,
      causal: [{ key, phase: "answer" }],
    } satisfies Observation;

    const second = { ...answer, step: 3 };
    const base = trace(commit, answer, commit, second, barrier);
    assert.equal(compareTraces(base, base), undefined);
    assert.equal(
      compareTraces(base, trace(commit, answer, second, commit, barrier))
        ?.reason,
      `candidate: violated commit before answer (${key})`
    );
  }
});

const filed = { at: 123, seal: "directorate-20260918112233-0a0b0c" };

const filing = (firstId: string, replayId = firstId): RawTrace => {
  const notice = (
    phase: "attempt" | "admitted",
    step: number,
    id: string
  ): Observation => ({
    ...event(`admission-${phase}`, step, "session:owner", { id }),
    filing: { ...filed, id, phase },
  });

  return {
    ...trace(
      notice("attempt", 1, firstId),
      notice("admitted", 1, firstId),
      barrier,
      notice("attempt", 6, replayId)
    ),
    filingReplay: filed,
  };
};

test("filing replay compares literal IDs on both pre-dedupe attempts and demands one admission", () => {
  const base = filing("msg_filed");
  assert.equal(compareTraces(base, filing("msg_filed")), undefined);
  assert.match(
    compareTraces(base, filing("msg_filed", "msg_minted"))?.reason ?? "",
    /two raw attempts/u
  );
  assert.match(
    compareTraces(base, filing("msg_renamed"))?.reason ?? "",
    /ordered/u
  );
  assert.match(
    compareTraces(base, { ...base, events: base.events.slice(0, -1) })
      ?.reason ?? "",
    /two raw attempts/u
  );
  const [, admission] = base.events;
  assert.ok(admission);
  assert.match(
    compareTraces(base, {
      ...base,
      events: [...base.events, { ...admission, order: base.events.length }],
    })?.reason ?? "",
    /one admission/u
  );
  assert.match(
    compareTraces(base, {
      ...base,
      freshIds: [
        { kind: "ship-message", origin: "replay", value: "msg_filed" },
      ],
    })?.reason ?? "",
    /not fresh/u
  );
});

const wireTrace = (
  root: string,
  pid: number,
  change = (text: string) => text
): RawTrace => {
  const file = (name: string) => `${root}/state/${name}`;
  const lease = `{"acquiredAt":10, "host":"node", "pid":${pid}, "extra":{"pid":10}, "note":"\\"pid\\":10"}`;
  const seal = `{\n  "host": ${JSON.stringify(`${root}/repo`)}, "repo": ${JSON.stringify(`${root}/repo`)}, "pid": ${pid}, "description": "/outside/other"\n}`;
  const journal = `{"ledger":"{}", "seal":${JSON.stringify(seal)}}`;

  return {
    ...trace(
      event("fs.write", 0, file("server.lease"), {
        action: "link",
        file: file("server.lease"),
        value: { text: change(lease) },
      }),
      event("fs.write", 1, "review:seal", {
        file: file("seal/commit.json"),
        value: { text: change(journal) },
      }),
      event("barrier", 2, "world", {
        files: [{ file: file("seal/seal.json"), text: change(seal) }],
      })
    ),
    freshIds: [{ kind: "pid", origin: "process", value: pid }],
    roots: { REPO: `${root}/repo`, STATE: `${root}/state` },
  };
};

test("only observed lease and seal fields rename while journal escaping and file bytes remain significant", () => {
  const base = wireTrace('/tmp/a"quoted', 10);
  const candidate = '/tmp/b"quoted';
  assert.equal(compareTraces(base, wireTrace(candidate, 11)), undefined);

  const edits = [
    (text: string) => text.replace('"acquiredAt":10', '"acquiredAt":11'),
    (text: string) => text.replace('"extra":{"pid":10}', '"extra":{"pid":11}'),
    (text: string) =>
      text.replace(String.raw`\"pid\":10`, String.raw`\"pid\":11`),
    (text: string) => text.replace('"pid":11,', '"pid":11.0,'),
    (text: string) =>
      text.replace('"host":"node", "pid":11', '"pid":11, "host":"node"'),
    (text: string) => text.replace(', "seal":', ',"seal":'),
    (text: string) =>
      text.startsWith('{"ledger"')
        ? text.replace("/outside/other", String.raw`\/outside/other`)
        : text,
    (text: string) =>
      text.startsWith('{"ledger"')
        ? text.replace("/outside/other", `${candidate}/repo`)
        : text,
  ];

  for (const edit of edits) {
    assert.ok(
      compareTraces(base, wireTrace(candidate, 11, edit)),
      edit.toString()
    );
  }
});

const replyWithPid = (pid: number): RawTrace => ({
  ...trace(
    event("reply", 1, "tool:details", { pid, text: `{"pid":${pid}}` }),
    barrier
  ),
  freshIds: [{ kind: "pid", origin: "process", value: pid }],
});

test("a reply's unrelated PID and JSON-shaped prose are compared literally", () => {
  assert.equal(compareTraces(replyWithPid(10), replyWithPid(11))?.step, 1);
});

const bindingTrace = (
  repo: string,
  file: string,
  detail = "",
  edit = (wire: string) => wire
): RawTrace => ({
  ...trace(
    event("fs.write", 1, file, {
      action: file.endsWith(".json") ? "rename" : "write",
      file,
      value: {
        text: edit(
          JSON.stringify({
            kind: "takeover",
            location: JSON.stringify([repo, detail]),
            version: 1,
          })
        ),
      },
    }),
    barrier
  ),
  roots: { REPO: repo, STATE: "/state" },
});

test("binding intent equates only the REPO directory in its nested location wire", () => {
  const old = '/world/old/repo"quoted';
  const next = '/world/new/repo"quoted';

  const files = [
    "/state/.bindings/ses_successor.json",
    "/state/.bindings/.intent-000001/000000000000",
  ];

  for (const file of files) {
    const base = bindingTrace(old, file);
    assert.equal(compareTraces(base, bindingTrace(next, file)), undefined);
    assert.ok(compareTraces(base, bindingTrace(next, file, "workspace")));
    assert.ok(
      compareTraces(
        base,
        bindingTrace(next, file, "", (wire) =>
          wire.replace("/world/new", "/out/side")
        )
      )
    );
    assert.ok(
      compareTraces(
        base,
        bindingTrace(next, file, "", (wire) =>
          wire.replace("/world/new", String.raw`\/world/new`)
        )
      )
    );
    assert.ok(
      compareTraces(
        base,
        bindingTrace(next, file, "", (wire) =>
          wire.replace(',"version"', ', "version"')
        )
      )
    );
    assert.ok(
      compareTraces(
        bindingTrace(old, file, "", (wire) =>
          wire.replace(
            '"version":1',
            `"host":${JSON.stringify(old)},"version":1`
          )
        ),
        bindingTrace(next, file, "", (wire) =>
          wire.replace(
            '"version":1',
            `"host":${JSON.stringify(next)},"version":1`
          )
        )
      )
    );
  }

  const unrelated = "/state/.bindings/.intent-not-one/000000000000";
  assert.ok(
    compareTraces(bindingTrace(old, unrelated), bindingTrace(next, unrelated))
  );
});

const zipTrace = (
  repo: string,
  pid: number,
  archive: (entries: readonly TraceValue[]) => readonly TraceValue[] = (
    entries
  ) => entries
): RawTrace => {
  const file = "/state/exports/review.zip";

  const entries = archive([
    {
      path: "seal/seal.json",
      text: `{"host":${JSON.stringify(repo)},"pid":${pid},"repo":${JSON.stringify(repo)}}`,
      type: "File",
    },
    { path: "seal/snapshot/a", text: "literal text", type: "File" },
    { base64: "AA==", path: "seal/snapshot/a", type: "File" },
  ]);

  return {
    ...trace(
      event("fs.write", 1, file, {
        action: "link",
        file,
        value: { archive: entries },
      }),
      event("barrier", 2, "world", { files: [{ archive: entries, file }] })
    ),
    freshIds: [{ kind: "pid", origin: "process", value: pid }],
    roots: { REPO: repo, STATE: "/state" },
  };
};

test("only the ZIP seal record maps identities; bytes, entry shape, order and duplicates compare", () => {
  const base = zipTrace("/old/repo", 10);
  assert.equal(compareTraces(base, zipTrace("/new/repo", 11)), undefined);
  assert.ok(
    compareTraces(
      base,
      zipTrace("/new/repo", 11, (entries) => entries.toReversed())
    )
  );
  assert.ok(
    compareTraces(
      base,
      zipTrace("/new/repo", 11, (entries) => entries.slice(0, -1))
    )
  );
  assert.ok(
    compareTraces(
      base,
      zipTrace("/new/repo", 11, (entries) => [
        {
          path: "seal/seal.json",
          text: '{"host": "/new/repo","pid":11,"repo":"/new/repo"}',
          type: "File",
        },
        ...entries.slice(1),
      ])
    )
  );
  assert.ok(
    compareTraces(
      base,
      zipTrace("/new/repo", 11, (entries) => [
        entries[0] ?? null,
        { path: "seal/snapshot/a", text: "/new/repo", type: "Directory" },
        { base64: "AQ==", path: "seal/snapshot/a", type: "File" },
      ])
    )
  );
});

const freshSealTrace = (
  seal: string,
  edit = (wire: string) => wire
): RawTrace => {
  const intent = "/state/.bindings/ses_successor.json";
  const zip = `/state/exports/${seal}-oracle-1.zip`;
  const sealWire = `{"id":"${seal}","recheckOf":"${seal}","description":"literal prose"}`;

  const entries = [
    {
      path: "manifest.json",
      text: edit(`{"seal":"${seal}","formatVersion":1}`),
      type: "File",
    },
    { path: "seal/seal.json", text: edit(sealWire), type: "File" },
    {
      path: "seal/snapshot/user.txt",
      text: edit("arbitrary user data"),
      type: "File",
    },
  ];

  return {
    ...trace(
      event("fs.write", 1, intent, {
        action: "rename",
        file: intent,
        value: {
          text: edit(
            `{"kind":"takeover","priorSeal":"${seal}","proposed":"${seal}"}`
          ),
        },
      }),
      event("fs.write", 2, `review:${seal}`, {
        action: "link",
        file: zip,
        value: { archive: entries },
      }),
      event("reply", 2, `review:${seal}`, {
        content: `Exported ${seal} to ${zip}. This is a ZIP.`,
      }),
      event("barrier", 3, "world", { files: [{ archive: entries, file: zip }] })
    ),
    freshIds: [{ kind: "seal", origin: "capture:ses_liaison:0", value: seal }],
    roots: { STATE: "/state" },
  };
};

test("fresh seal suffixes map at typed intent, seal and manifest references and published ZIP paths", () => {
  const first = "directorate-20260101000000-aaaaaa";
  const second = "directorate-20260101000000-bbbbbb";
  const base = freshSealTrace(first);
  const twin = freshSealTrace(second);

  assert.equal(compareTraces(base, twin), undefined);
  assert.ok(
    compareTraces(base, freshSealTrace("directorate-20260101000001-bbbbbb"))
  );
  assert.ok(
    compareTraces({ ...base, freshIds: [] }, { ...twin, freshIds: [] })
  );
  assert.ok(
    compareTraces(
      base,
      freshSealTrace(second, (wire) =>
        wire.replace('"formatVersion":1', '"formatVersion":2')
      )
    )
  );
  assert.ok(
    compareTraces(
      base,
      freshSealTrace(second, (wire) => wire.replace('"id":', '"id": '))
    )
  );
  assert.ok(
    compareTraces(
      base,
      freshSealTrace(second, (wire) =>
        wire.replace('"id":', String.raw`"\u0069d":`)
      )
    )
  );
  assert.ok(
    compareTraces(
      base,
      freshSealTrace(second, (wire) =>
        wire.replace(
          '"formatVersion":1',
          `"unknown":"${second}","formatVersion":1`
        )
      )
    )
  );
  assert.ok(
    compareTraces(
      freshSealTrace(first, (wire) =>
        wire
          .replace("arbitrary user data", first)
          .replace("literal prose", first)
      ),
      freshSealTrace(second, (wire) =>
        wire
          .replace("arbitrary user data", second)
          .replace("literal prose", second)
      )
    )
  );
});

const entered = event("step", 3, "script", { op: "entered" });

const heartbeat = event("fs.write", 2, "/state/server.lease", {
  action: "utimes",
  file: "/state/server.lease",
  value: { modified: "2026-01-01T00:00:15.000Z" },
});

const storageRead = event("storage.read", 3, "ship:sesOne", {
  key: "ship:sesOne",
  value: { status: "waiting" },
});

const hostRead = event("session.read", 2, "sesTwo", { agent: "build" });

test("ambient effects can straddle a step receipt, and native reads are diagnostic only", () => {
  const nativeRead = event("fs.read", 2, heartbeat.subject, {
    file: heartbeat.subject,
    text: "lease holder record",
  });

  const base = trace(
    nativeRead,
    heartbeat,
    hostRead,
    entered,
    storageRead,
    barrier
  );

  const candidate = trace(
    { ...storageRead, step: 2 },
    entered,
    { ...hostRead, step: 3 },
    { ...heartbeat, step: 3 },
    barrier
  );

  assert.equal(compareTraces(base, candidate), undefined);
  assert.equal(
    base.events[0]?.kind,
    "fs.read",
    "comparison leaves raw diagnostics intact"
  );
});

test("heartbeat writes, host read outcomes and hold receipts remain observable", () => {
  const base = trace(heartbeat, entered, hostRead, storageRead, barrier);

  const changedBeat = event("fs.write", 2, heartbeat.subject, {
    action: "utimes",
    file: heartbeat.subject,
    value: { modified: "2026-01-01T00:00:08.000Z" },
  });

  const variants = [
    trace(entered, hostRead, storageRead, barrier, heartbeat),
    trace(changedBeat, entered, hostRead, storageRead, barrier),
    trace(
      heartbeat,
      entered,
      { ...hostRead, data: null },
      storageRead,
      barrier
    ),
    trace(
      heartbeat,
      entered,
      hostRead,
      { ...storageRead, data: { key: "ship:sesOne" } },
      barrier
    ),
    trace(
      heartbeat,
      { ...entered, data: { op: "release" } },
      hostRead,
      storageRead,
      barrier
    ),
    trace(heartbeat, { ...entered, step: 4 }, hostRead, storageRead, barrier),
    trace(heartbeat, entered, hostRead, storageRead, { ...barrier, step: 6 }),
  ];

  for (const candidate of variants) {
    assert.ok(compareTraces(base, candidate));
  }
});

test("same-name callbacks and replies retain their originating steps", () => {
  const callback = event("hook.callback", 1, "session:sesOne", {
    domain: "hook",
    name: "session.context",
  });

  const finished = { ...callback, kind: "reply" };
  const scan = event("storage.scan", 0, "ship:", { entries: [] });

  const base = trace(
    scan,
    callback,
    { ...callback, step: 2 },
    finished,
    { ...finished, step: 2 },
    barrier
  );

  assert.ok(
    compareTraces(
      base,
      trace(
        scan,
        { ...callback, step: 2 },
        callback,
        finished,
        { ...finished, step: 2 },
        barrier
      )
    )
  );
  assert.ok(
    compareTraces(
      base,
      trace(
        scan,
        callback,
        { ...callback, step: 2 },
        { ...finished, step: 2 },
        { ...finished, step: 2 },
        barrier
      )
    )
  );
  assert.ok(
    compareTraces(
      base,
      trace(
        { ...scan, step: 1 },
        callback,
        { ...callback, step: 2 },
        finished,
        { ...finished, step: 2 },
        barrier
      )
    )
  );
});
