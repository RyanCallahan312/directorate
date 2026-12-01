import assert from "node:assert/strict";
import { test } from "node:test";

import { Result } from "effect";

import {
  parseRequest,
  recheckFlag,
  requestText,
  startsWithRecheck,
} from "../src/workflow/review/request.ts";

const SEAL = "directorate-20261126120000-abc123";

test("recheckFlag reads a leading --recheck, with or without a seal", () => {
  assert.deepEqual(recheckFlag("--recheck"), { rest: "", seal: undefined });
  assert.deepEqual(recheckFlag(`--recheck ${SEAL}`), { rest: "", seal: SEAL });
  assert.deepEqual(recheckFlag(`--recheck=${SEAL}`), { rest: "", seal: SEAL });
  assert.deepEqual(recheckFlag(`  \n--recheck ${SEAL}`), {
    rest: "",
    seal: SEAL,
  });
  assert.deepEqual(recheckFlag(`--recheck ${SEAL}  focus on auth `), {
    rest: "focus on auth",
    seal: SEAL,
  });
  assert.deepEqual(recheckFlag("--recheck focus on auth"), {
    rest: "focus on auth",
    seal: undefined,
  });
});

test("recheckFlag leaves a bad --recheck= value in the rest, for the command to refuse", () => {
  assert.deepEqual(recheckFlag("--recheck=bad"), {
    rest: "=bad",
    seal: undefined,
  });
});

test("recheckFlag needs the flag itself, first and in lower case", () => {
  assert.equal(recheckFlag("--rechecks"), undefined);
  assert.equal(recheckFlag("review --recheck"), undefined);
  assert.equal(recheckFlag("--RECHECK"), undefined);
  assert.equal(recheckFlag(""), undefined);
});

test("startsWithRecheck matches a leading --recheck in any case", () => {
  assert.equal(startsWithRecheck("--recheck"), true);
  assert.equal(startsWithRecheck("  --ReCheck=x"), true);
  assert.equal(startsWithRecheck(`--recheck ${SEAL} more`), true);
  assert.equal(startsWithRecheck("--rechecks"), false);
  assert.equal(startsWithRecheck("please --recheck"), false);
});

test("Review scope is leading-only and leaves the original body alone without a leading flag", () => {
  const literal = "  review --scope local and explain why \n";
  const body = Result.getOrThrow(parseRequest(literal));

  assert.equal(body.body, literal);
  assert.equal(body.scope, undefined);

  const scoped = Result.getOrThrow(
    parseRequest(" \n--scope=local audit auth  ")
  );

  assert.equal(scoped.body, "audit auth");
  assert.equal(scoped.scope, "local");
  assert.equal(
    Result.match(parseRequest("--scope unknown"), {
      onFailure: (message) => message,
      onSuccess: () => "accepted",
    }),
    "Use --scope branch, --scope local, or --scope repository."
  );
});

test("a bare Review asks while a bare Ship uses defaults; a scope or body makes both carry the request", () => {
  const bare = Result.getOrThrow(parseRequest("  "));

  assert.match(requestText(bare, "ask"), /use the question tool/u);
  assert.match(
    requestText(bare, "defaults"),
    /Do not ask about mode or panel\./u
  );

  for (const text of ["--scope branch", "audit auth"]) {
    const request = Result.getOrThrow(parseRequest(text));

    assert.equal(requestText(request, "ask"), requestText(request, "defaults"));
    assert.match(
      requestText(request, "ask"),
      /Interpret it as natural language/u
    );
  }
});
