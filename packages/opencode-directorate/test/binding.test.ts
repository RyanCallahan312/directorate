// The session's Binding: a replacement interrupted between its two records is repaired from its pending-binding intent
// (an uncommitted new review is cleaned away and never captured again; a committed one finishes), an old review's filing
// never erases a newer review's marker, and a takeover commits before the review it replaces is filed.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { Schema } from "effect";

import { SessionIdSchema } from "../src/platform/host-id.ts";
import { SealIdSchema } from "../src/seal/seal-id.ts";
import { BindingIntent } from "../src/workflow/review/binding.ts";
import { entries, harness, reload, repo, state } from "./harness.ts";
import type { Harness } from "./harness.ts";

/** A path under the harness's temporary state root; the tests never touch anything else. */
const underState = (...parts: string[]) => {
  const file = path.join(state, ...parts);
  assert.ok(file.startsWith(state), "only the harness's state root");

  return file;
};

const intentFile = (session: string) =>
  underState(".bindings", `${encodeURIComponent(session)}.json`);

const writeIntent = (intent: BindingIntent) => {
  mkdirSync(underState(".bindings"), { recursive: true });
  writeFileSync(
    intentFile(intent.session),
    Schema.encodeSync(Schema.fromJsonString(BindingIntent))(intent)
  );
};

/** The stored custody and report fields a test reads. */
const StoredSchema = Schema.fromJsonString(
  Schema.Struct({
    abandoned: Schema.optional(Schema.Boolean),
    ownerSession: Schema.optional(Schema.String),
    reportedAt: Schema.optional(Schema.String),
    resumedAt: Schema.optional(Schema.String),
  })
);

/** The stored seal's custody and report fields, as written. */
const stored = (seal: string) =>
  Schema.decodeSync(StoredSchema)(
    readFileSync(underState(seal, "seal.json"), "utf-8")
  );

/** Seals a review for `session` and returns its id. */
const sealFor = async (h: Harness, session = "lead", input = {}) => {
  const sealed = await h.call(
    "directorate_seal",
    { target: { kind: "local" }, ...input },
    "directorate_liaison",
    session
  );

  return h.sealOf(sealed.content);
};

const marker = (session: string) =>
  entries.get(session)?.get("directorate-seal") ?? "";

test("a replacement stopped before its new review committed is cleaned away, never captured again, and the session's review stays", async () => {
  const h = await harness(repo());
  const lead = h.S("lead");
  const a = await sealFor(h);

  // As a crash mid-capture leaves it: the new review's directory without a committed record, and the intent.
  const proposed = SealIdSchema.make("directorate-20990101000000-a1a1a1");
  mkdirSync(underState(proposed));
  writeFileSync(underState(proposed, "diff.patch"), "partial");
  writeIntent(
    BindingIntent.make({
      kind: "replace",
      link: "none",
      priorOwner: SessionIdSchema.make(lead),
      priorSeal: SealIdSchema.make(a),
      proposed,
      session: SessionIdSchema.make(lead),
      version: 1,
    })
  );

  // The next activation's Binding for the session repairs it before the session's next start.
  const next = await reload(h);

  await assert.rejects(
    next.call("directorate_seal", { target: { kind: "local" } }),
    new RegExp(`already holds an active containment seal ${a}`, "u")
  );
  assert.equal(existsSync(underState(proposed)), false, "cleaned away");
  assert.equal(existsSync(intentFile(lead)), false, "the intent is gone");
  assert.equal(stored(a).reportedAt, undefined, "the session's review stays");
});

test("a replacement stopped after its new review committed finishes: the prior review is filed as abandoned and the marker moves", async () => {
  const h = await harness(repo());
  const lead = h.S("lead");
  const a = await sealFor(h);

  const b = await sealFor(h, "other");

  // As a crash right after the new review committed leaves it: sealed for this session, the prior not yet retired.
  const sealFile = underState(b, "seal.json");

  writeFileSync(
    sealFile,
    readFileSync(sealFile, "utf-8").replaceAll(h.S("other"), lead)
  );
  writeIntent(
    BindingIntent.make({
      kind: "replace",
      link: "none",
      priorOwner: SessionIdSchema.make(lead),
      priorSeal: SealIdSchema.make(a),
      proposed: SealIdSchema.make(b),
      session: SessionIdSchema.make(lead),
      version: 1,
    })
  );

  const next = await reload(h);

  await assert.rejects(
    next.call("directorate_seal", { target: { kind: "local" } }),
    new RegExp(`already holds an active containment seal ${b}`, "u")
  );
  assert.ok(stored(a).reportedAt, "the prior review was filed");
  assert.equal(stored(a).abandoned, true);
  assert.match(marker(lead), new RegExp(b, "u"));
  assert.equal(existsSync(intentFile(lead)), false, "the intent is gone");
});

test("abandoning files the old review without erasing the new review's marker", async () => {
  const h = await harness(repo());
  const lead = h.S("lead");
  const a = await sealFor(h);

  const b = await sealFor(h, "lead", { abandon: true });

  assert.ok(stored(a).reportedAt);
  assert.match(marker(lead), new RegExp(b, "u"));
  assert.doesNotMatch(marker(lead), new RegExp(a, "u"));
  assert.equal(existsSync(intentFile(lead)), false);
});

test("a takeover commits before the review it replaces is filed, and moves the marker", async () => {
  const h = await harness(repo());
  const s2 = h.S("s2");
  const a = await sealFor(h, "s1");

  const c = await sealFor(h, "s2");

  await h.call(
    "directorate_seal",
    { abandon: true, resume: a },
    "directorate_liaison",
    "s2"
  );

  const taken = stored(a);
  const replaced = stored(c);

  assert.equal(taken.ownerSession, s2);
  assert.ok(replaced.reportedAt);
  assert.equal(replaced.abandoned, true);
  assert.ok(
    Date.parse(String(replaced.reportedAt)) >=
      Date.parse(String(taken.resumedAt)),
    "new before old"
  );
  assert.match(marker(s2), new RegExp(a, "u"));
  assert.equal(existsSync(intentFile(s2)), false);
});
