import { afterEach, test } from "bun:test";
import assert from "node:assert/strict";

import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import type { Plugin } from "@opencode/plugin/effect";
import { fromPartial } from "@total-typescript/shoehorn";
import { Schema, Cause, Effect, Exit, FileSystem, Path } from "effect";

import {
  AgentIdSchema,
  agentNamed,
  agentOf,
  Auditor,
  Compliance,
  Liaison,
  SeatAgent,
} from "../../src/agents/agent.ts";
import {
  accessDecision,
  AccessRequestSchema,
  isCallerRefused,
} from "../../src/agents/permission-policy.ts";
import {
  BundledFileInvalid,
  parseMarkdown,
  registerBundled,
} from "../../src/agents/registration.ts";
import { Host } from "../../src/platform/platform.ts";
import { runPromise, runPromiseExit, verifyLogs } from "../logs.ts";

afterEach(verifyLogs);

test("Agent.is: true only for the agent's own id; false for another agent's, an unknown name, or none", () => {
  for (const id of AgentIdSchema.literals) {
    for (const agent of [Liaison, Auditor, SeatAgent, Compliance]) {
      assert.equal(agent.is(id), agentOf(id) === agent, `${agent.id} is ${id}`);
    }
  }

  for (const name of [undefined, "", "build", "Directorate_Liaison"]) {
    assert.equal(Liaison.is(name), false, String(name));
  }
});

test("accessDecision: unnamed, unknown, and non-dispatching callers are refused", () => {
  const cases = [
    [undefined, undefined, true, "unnamed caller, harness tool"],
    [undefined, Auditor, true, "unnamed caller, dispatch"],
    ["", undefined, true, "empty name, harness tool"],
    ["Directorate_Liaison", Compliance, true, "a near-miss name, dispatch"],
    ["build", undefined, true, "another agent, harness tool"],
    ["build", Compliance, true, "another agent, dispatch"],
    [Auditor.id, undefined, false, "a Directorate agent, harness tool"],
    [Auditor.id, Compliance, true, "an Auditor dispatching"],
    [Liaison.id, Compliance, false, "the Liaison dispatching"],
  ] as const;

  for (const [caller, child, refused, name] of cases) {
    const request = child
      ? AccessRequestSchema.cases.DirectorateChild.make({ child })
      : AccessRequestSchema.cases.HarnessTool.make({});

    assert.equal(
      isCallerRefused(accessDecision(request, agentNamed(caller))),
      refused,
      name
    );
  }
});

/** The message parseMarkdown fails with for a bundled agent file holding `text`. */
const fails = async (text: string) => {
  const exit = await runPromiseExit(
    parseMarkdown("/plugin/agents/directorate_seat.md", text)
  );

  assert.ok(Exit.isFailure(exit));
  const [error] = exit.cause.reasons;

  assert.ok(
    error && "error" in error && Schema.is(BundledFileInvalid)(error.error)
  );

  return error.error.message;
};

test("parseMarkdown: a bundled file without or with broken frontmatter fails naming the file", async () => {
  assert.equal(
    await fails("no frontmatter here\n"),
    "Invalid bundled file /plugin/agents/directorate_seat.md: missing YAML frontmatter"
  );

  assert.match(
    await fails("---\ndescription: [unclosed\n---\nbody\n"),
    /^Invalid bundled file \/plugin\/agents\/directorate_seat\.md: \S/u
  );

  const ok = await runPromise(
    parseMarkdown("/p.md", "---\ndescription: d\n---\n\n body \n")
  );

  assert.deepEqual(ok, {
    content: "body",
    data: { description: "d" },
    path: "/p.md",
  });
});

test("an invalid bundled skill prevents installation of both editor transforms", async () => {
  await runPromise(
    Effect.gen(function* invalidBundle() {
      const real = yield* FileSystem.FileSystem;
      const paths = yield* Path.Path;
      const files: string[] = [];
      const transforms: string[] = [];

      const fs = FileSystem.FileSystem.of({
        ...real,
        readFileString: (file, options) => {
          files.push(paths.basename(file));

          return file.endsWith("SKILL.md")
            ? Effect.succeed("---\nname: invalid\n---\nbody\n")
            : real.readFileString(file, options);
        },
      });

      // SAFETY: registration uses only these host transform registrations.
      const host = fromPartial<Plugin.Context>({
        agent: {
          transform: () =>
            Effect.sync(() => {
              transforms.push("agent");
            }),
        },
        skill: {
          transform: () =>
            Effect.sync(() => {
              transforms.push("skill");
            }),
        },
      });

      const exit = yield* Effect.exit(
        registerBundled().pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Host, host)
        )
      );

      assert.ok(Exit.isFailure(exit));
      assert.match(
        Cause.pretty(exit.cause),
        /Invalid bundled file .*SKILL\.md/u
      );
      assert.deepEqual(files, [
        ...AgentIdSchema.literals.map((id) => `${id}.md`),
        "SKILL.md",
      ]);
      assert.deepEqual(
        transforms,
        [],
        "no transform installed before bundle validation"
      );
    }).pipe(
      Effect.scoped,
      Effect.provide([NodeFileSystem.layer, NodePath.layer])
    )
  );
});
