import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { ciScripts, filingReplayScript, generateCorpus } from "./corpus.ts";
import { runScript } from "./host.ts";
import type { Script } from "./script.ts";
import type { RawEvent } from "./trace.ts";
import { field } from "./world.ts";

const testEntry = () => {
  const override = process.env.ORACLE_ENTRY;

  if (override === undefined) {
    return new URL(import.meta.resolve("@rc312/opencode-directorate"));
  }

  if (process.env.CI) {
    throw new Error(
      "ORACLE_ENTRY is only for local admission; CI runs the package entry"
    );
  }

  const url = new URL(override);
  const file = fileURLToPath(url);

  if (
    url.search ||
    url.hash ||
    !url.pathname.endsWith("/packages/opencode-directorate/src/index.ts") ||
    !existsSync(file)
  ) {
    throw new Error(
      "ORACLE_ENTRY must name an existing local Directorate revision entry"
    );
  }

  return url;
};

const entry = testEntry();

const expectedReceipts = ({ steps }: Script) =>
  steps.map((step, index) => {
    const data = Object.fromEntries(
      Object.entries({
        action: step.op === "inboxSettle" ? step.action : undefined,
        op: step.op,
        task: "task" in step ? step.task : undefined,
      }).filter(([, value]) => value !== undefined)
    );

    return { data, step: index, subject: "script" };
  });

const checkReceipts = (script: Script, receipts: readonly RawEvent[]) =>
  assert.deepEqual(
    receipts.map(({ data, step, subject }) => ({ data, step, subject })),
    expectedReceipts(script)
  );

test("host receipts cover the exact script order and join follows the actual deferred outcome", async () => {
  const [, script] = ciScripts;
  assert.ok(script);
  const trace = await runScript(entry, script);
  const receipts = trace.events.filter(({ kind }) => kind === "step");
  const [first, second, ...rest] = receipts;
  assert.ok(first && second);
  checkReceipts(script, receipts);
  assert.throws(
    () => checkReceipts(script, receipts.slice(1)),
    assert.AssertionError
  );
  assert.throws(
    () => checkReceipts(script, [first, ...receipts]),
    assert.AssertionError
  );
  assert.throws(
    () => checkReceipts(script, [second, first, ...rest]),
    assert.AssertionError
  );

  const receiptFor = (op: string) =>
    receipts.find((event) => field(event.data, "op") === op);

  const launch = receiptFor("command");
  const release = receiptFor("release");
  const join = receiptFor("join");
  assert.ok(launch && release && join);

  const replies = trace.events.filter(
    (event) => event.kind === "reply" && event.step === launch.step
  );

  assert.equal(replies.length, 1);
  const [reply] = replies;
  assert.ok(
    reply &&
      launch.order < release.order &&
      release.order < reply.order &&
      reply.order < join.order
  );
});

test("a deferred activation reports its actual completion at the launch step", async () => {
  const trace = await runScript(entry, {
    steps: [
      { op: "activate", task: "boot" },
      { op: "join", task: "boot" },
      { op: "barrier" },
      { op: "close" },
    ],
  });

  const completed = trace.events.find(({ kind }) => kind === "host.lifecycle");
  const [reply, other] = trace.events.filter(({ kind }) => kind === "reply");

  const join = trace.events.find(
    ({ kind, step }) => kind === "step" && step === 1
  );

  assert.ok(completed && reply && join);
  assert.equal(other, undefined);
  assert.equal(completed.step, 0);
  assert.equal(reply.step, 0);
  assert.deepEqual(reply.data, {
    op: "activate",
    outcome: "completed",
    task: "boot",
  });
  assert.ok(completed.order < reply.order && reply.order < join.order);
});

test("repeated notifications reuse one envelope without projecting the host turn twice", async () => {
  const session = "ses_lead";

  const ending = {
    notification: "emit",
    op: "execution",
    outcome: "succeeded",
    session,
  } as const;

  const trace = await runScript(entry, {
    steps: [
      { op: "activate" },
      { agent: "build", notification: "emit", op: "sessionCreate", session },
      ending,
      { ...ending, notification: "repeat" },
      { op: "barrier" },
      { op: "close" },
    ],
  });

  const events = trace.events.filter(
    (event) =>
      event.kind === "host.event" &&
      field(event.data, "type") === "session.execution.succeeded"
  );

  assert.equal(events.length, 2);
  const [first, second] = events;
  assert.ok(first && second);
  assert.deepEqual(first.data, second.data);
  const barrier = trace.events.find((event) => event.kind === "barrier");
  const history = field(field(barrier?.data, "history"), session);
  assert.ok(Array.isArray(history));
  assert.equal(history.length, 1);
});

test("the registered settings RPC accepts the omitted input", async () => {
  const trace = await runScript(entry, {
    steps: [
      { op: "activate" },
      { method: "settings", op: "rpc" },
      { op: "barrier" },
      { op: "close" },
    ],
  });

  const reply = trace.events.find(
    (event) =>
      event.kind === "reply" && event.subject === "directorate.settings"
  );

  assert.equal(
    field(field(reply?.data, "value"), "effective"),
    "Directorate defaults"
  );
});

test("public export records the published ZIP entries before the reply", async () => {
  const session = "ses_liaison";

  const trace = await runScript(entry, {
    steps: [
      { op: "activate" },
      {
        agent: "directorate_liaison",
        notification: "emit",
        op: "sessionCreate",
        session,
      },
      {
        agent: "directorate_liaison",
        bindSeal: "saved",
        input: { mode: "default", target: { kind: "local" } },
        name: "directorate_seal",
        op: "tool",
        session,
      },
      {
        agent: "directorate_liaison",
        input: { seal: "$saved" },
        name: "directorate_export",
        op: "tool",
        session,
      },
      { op: "barrier" },
      { op: "close" },
    ],
  });

  const link = trace.events.find(
    (event) =>
      event.kind === "fs.write" &&
      String(field(event.data, "file")).endsWith(".zip")
  );

  const reply = trace.events.find(
    (event) =>
      event.kind === "reply" &&
      field(event.data, "name") === "directorate_export"
  );

  assert.ok(link && reply && link.order < reply.order);
  const archive = field(field(link.data, "value"), "archive");
  assert.ok(Array.isArray(archive));
  assert.ok(archive.some((item) => field(item, "path") === "manifest.json"));
  assert.ok(
    archive.some(
      (item) =>
        field(item, "path") === "sessions/" &&
        field(item, "type") === "Directory"
    )
  );
  assert.ok(
    archive.some((item) => field(item, "path") === `sessions/${session}.json`)
  );
  assert.equal(link.causal?.at(0)?.key, reply.causal?.at(0)?.key);
});

test("public Ship sends only after visible exact-ID intent and answers after acknowledgement", async () => {
  const [, script] = ciScripts;
  assert.ok(script);

  const trace = await runScript(entry, script);

  const attempt = trace.events.find(
    (event) =>
      event.kind === "inbox.attempt" && event.subject === "ship:ses_lead"
  );

  assert.ok(attempt, "Ship reached the manual prompt wire");

  const id = field(attempt.data, "id");
  assert.deepEqual(
    trace.freshIds.filter(({ kind }) => kind === "ship-message"),
    [{ kind: "ship-message", origin: "prompt:ses_lead:0", value: id }]
  );
  const intent = field(attempt.data, "visibleShip");
  assert.ok(intent, "manual prompt must see its exact intent before admission");
  assert.equal(field(intent, "status"), "paused");
  assert.deepEqual(field(intent, "inbox"), { continuation: false, id });

  const key = `inbox:ses_lead:${String(id)}`;

  const at = (phase: string) =>
    trace.events.find((event) =>
      event.causal?.some((edge) => edge.phase === phase && edge.key === key)
    )?.order;

  const [write, send, commit, answer] = [
    "intent",
    "attempt",
    "commit",
    "answer",
  ].map(at);

  assert.ok(
    write !== undefined &&
      send !== undefined &&
      commit !== undefined &&
      answer !== undefined
  );
  assert.ok(
    write < send && send < commit && commit < answer,
    "intent → attempt → commit → answer"
  );
  assert.equal(trace.deadLetters, 0);
});

test("public filing reload attempts the same raw derived notice twice and admits it once", async () => {
  const trace = await runScript(entry, filingReplayScript);
  assert.deepEqual(trace.filingReplay, {
    at: "2026-01-01T00:00:00.000Z",
    seal: "directorate-20260101000000-c0c0c0",
  });

  const notices = trace.events.flatMap((event) =>
    event.filing ? [event.filing] : []
  );

  const attempts = notices.filter((notice) => notice.phase === "attempt");
  assert.equal(
    attempts.length,
    2,
    "both activation callbacks reached the host before dedupe"
  );
  assert.equal(
    attempts[1]?.id,
    attempts[0]?.id,
    "a replay must reuse the exact raw filing ID"
  );
  const [first] = attempts;
  assert.ok(first);

  const digest = createHash("sha256")
    .update(`${first.seal}:unattended`)
    .digest();

  const chars =
    "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

  const suffix = Array.from(digest.subarray(0, 14), (byte) =>
    chars.charAt(byte % 62)
  ).join("");

  const time = (BigInt(Date.parse(String(first.at))) * 4096n + 1n)
    .toString(16)
    .padStart(12, "0")
    .slice(-12);

  assert.equal(first.id, `msg_${time}${suffix}`);
  assert.equal(
    notices.filter((notice) => notice.phase === "admitted").length,
    1
  );
  assert.ok(!trace.freshIds.some(({ value }) => value === first.id));
  assert.ok(!trace.freshIds.some(({ value }) => value === first.seal));
  assert.equal(trace.deadLetters, 0);
});

test("an explicit intent-write fault never admits an input and a later world is clean", async () => {
  const script = generateCorpus(41_041, 16).at(5);
  assert.ok(script);
  assert.ok(
    script.steps.some((step) => step.op === "fault" && step.kind === "intent")
  );

  const failed = await runScript(entry, script);
  assert.ok(failed.events.some((event) => event.kind === "storage.error"));

  const storageError = failed.events.find(
    (event) => event.kind === "storage.error"
  );

  const id = field(field(field(storageError?.data, "value"), "inbox"), "id");
  assert.match(String(id), /^msg_/u);
  assert.deepEqual(
    failed.freshIds.filter(({ kind }) => kind === "ship-message"),
    [{ kind: "ship-message", origin: "prompt:ses_lead:0", value: id }]
  );
  assert.ok(!failed.events.some((event) => event.kind === "inbox.attempt"));
  assert.ok(
    failed.events.some(
      (event) =>
        event.kind === "reply" && Array.isArray(field(event.data, "causes"))
    )
  );
  assert.ok(!Object.values(failed.roots).some((root) => existsSync(root)));

  const next = await runScript(entry, filingReplayScript);
  assert.ok(
    next.events.some(
      (event) =>
        event.kind === "inbox.admit" && event.subject === "ship:ses_lead"
    )
  );
  assert.ok(!next.events.some((event) => event.kind === "storage.error"));
});

test("public unattended filing records successful on-disk publication in order", async () => {
  const owner = "ses_liaison";

  const seal = {
    agent: "directorate_liaison",
    input: { mode: "default", target: { kind: "local" } },
    name: "directorate_seal",
    op: "tool",
    session: owner,
  } as const;

  const script: Script = {
    steps: [
      { op: "activate" },
      {
        agent: "directorate_liaison",
        notification: "emit",
        op: "sessionCreate",
        session: owner,
      },
      seal,
      { op: "barrier" },
      { ...seal, input: { ...seal.input, abandon: true } },
      { op: "barrier" },
      { op: "close" },
    ],
  };

  const trace = await runScript(entry, script);
  const seals = trace.freshIds.filter(({ kind }) => kind === "seal");
  assert.equal(seals.length, 2);
  assert.deepEqual(
    seals.map(({ origin }) => origin),
    [`capture:${owner}:0`, `capture:${owner}:1`]
  );
  const mutations = trace.events.filter((event) => event.kind === "fs.write");

  const owed = mutations.find(
    (event) =>
      field(event.data, "action") === "rename" &&
      String(field(event.data, "file")).endsWith("/epilogue.owed")
  );

  assert.ok(owed, "observed completed rename of the owed note");

  const report = mutations.find(
    (event) =>
      event.subject === owed.subject &&
      String(field(event.data, "file")).endsWith("/report.md")
  );

  const sealWrite = mutations.find(
    (event) =>
      event.order > owed.order &&
      event.subject === owed.subject &&
      String(field(event.data, "file")).endsWith("/seal.json")
  );

  const notice = trace.events.find(
    (event) =>
      event.kind === "inbox.attempt" &&
      String(field(event.data, "text")).includes("directive for")
  );

  const removed = mutations.find(
    (event) =>
      event.subject === owed.subject &&
      field(event.data, "action") === "remove" &&
      String(field(event.data, "file")).endsWith("/epilogue.owed")
  );

  assert.ok(report && sealWrite && notice && removed);
  assert.ok(
    owed.order < report.order &&
      report.order < sealWrite.order &&
      sealWrite.order < notice.order &&
      notice.order < removed.order
  );
});
