import { test } from "bun:test";
// The plugin as it loads: its tools, hooks, agents, and skill, the review scope defaults, and the export and review commands.
import assert from "node:assert/strict";

import { Agent, Skill } from "@opencode/plugin/effect";
import { Session } from "@opencode/schema/session";
import {
  Result,
  Struct,
  DateTime,
  Effect,
  FileSystem,
  Path,
  Schema,
  Stream,
} from "effect";
import type { Types } from "effect";
import { Yaml, Zip } from "effect/encoding";

import { Dispatch } from "../../src/dispatch/run.ts";
import { CallIdSchema, SessionIdSchema } from "../../src/platform/host-id.ts";
import { PAGE_SIZE as EXPORT_PAGE_SIZE } from "../../src/records/export-list.ts";
import { SealInputSchema } from "../../src/review/binding/protocol.ts";
import { Seal, SealJson } from "../../src/seal/record.ts";
import { SealIdSchema } from "../../src/seal/seal-id.ts";
import { fakeCommandLayer } from "../cached-git-spawner.ts";
import { readText, runScoped, scopedTest, writeText } from "../effect-test.ts";
import { fixtureGit } from "../git-fixture.ts";
import {
  globalSettings,
  harness,
  present,
  repo,
  runEach,
  sealOf,
  state,
} from "../harness.ts";
import { hostResult } from "../host-failure.ts";
import { runPromise } from "../logs.ts";

const sealJson = Effect.fnUntraced(function* sealJson(id: string) {
  const path = yield* Path.Path;

  return yield* readText(path.join(state, id, "seal.json")).pipe(
    Effect.flatMap(Schema.decodeEffect(SealJson))
  );
});

const openCodeFixture = fakeCommandLayer("opencode", (args) => {
  const [command, action, value = ""] = args;

  if (value.startsWith("ses_missing-") || value.includes("/ses_missing-")) {
    return { exitCode: 1 };
  }

  if (command === "session" && action === "export" && value.startsWith("ses")) {
    return {
      stdout: `${JSON.stringify({
        info: { id: value },
        messages: [{ text: "private transcript" }],
      })}\n`,
    };
  }

  if (
    command === "api" &&
    action === "get" &&
    /^\/api\/experimental\/session\/ses[\w-]+\/log\?follow=false$/u.test(value)
  ) {
    return { stdout: 'data: {"type":"session.created"}\n\n' };
  }

  return { exitCode: 2 };
});

const exportHarness = async (dir: string) =>
  await harness(
    dir,
    undefined,
    undefined,
    undefined,
    undefined,
    openCodeFixture
  );

const readArchive = Effect.fnUntraced(function* readArchive(archive: string) {
  const fs = yield* FileSystem.FileSystem;

  return yield* fs.stream(archive).pipe(
    Stream.pipeThroughChannel(Zip.decode()),
    Stream.filter((entry) => entry.header.type === "File"),
    Stream.mapEffect((entry) =>
      Stream.mkString(Stream.decodeText(entry.body)).pipe(
        Effect.map((content) => [entry.header.path, content] as const)
      )
    ),
    Stream.runCollect,
    Effect.map((files) => new Map(files))
  );
});

test("registers review, export, and settings tools, four hooks, and the settings RPC; tools assert permission; auto target", async () => {
  const { tools, hooks, call, asserted, commands, rpcs } =
    await harness(repo());

  assert.ok(rpcs.has("directorate"));

  for (const name of [
    "directorate_configure",
    "directorate_coverage",
    "directorate_diff",
    "directorate_export",
    "directorate_export_list",
    "directorate_grep",
    "directorate_history",
    "directorate_ledger_add",
    "directorate_ledger_list",
    "directorate_ledger_return",
    "directorate_ledger_verdict",
    "directorate_ls",
    "directorate_map",
    "directorate_note",
    "directorate_read",
    "directorate_report",
    "directorate_seal",
    "directorate_wait",
  ]) {
    assert.ok(tools.has(name), `missing tool: ${name}`);
  }

  assert.ok(
    hooks["session.context"] &&
      hooks["permission.evaluate"] &&
      hooks["tool.execute.before"] &&
      hooks["tool.execute.after"]
  );
  assert.equal(tools.has("directorate_refresh"), false);
  assert.equal(commands.has("directorate-ship"), false);

  for (const [name, tool] of tools) {
    assert.doesNotMatch(
      JSON.stringify(Schema.toJsonSchemaDocument(tool.input)),
      /"null"/u,
      `${name}: optional inputs are absent keys, not anyOf-null`
    );
  }

  const contentResult = await call("directorate_seal", {
    mode: "standard",
    target: { kind: "auto" },
  });

  const out = contentResult.content;

  assert.match(out, /local changes .* 2 files · 2 regions/su);
  assert.doesNotMatch(out, /\n{3,}/u);
  sealOf(out);
  assert.deepEqual(asserted, ["directorate_liaison:directorate_seal"]);
});

test(
  "review scope falls back from explicit input to project, global, and branch defaults",
  scopedTest(function* resolvesReviewScope() {
    const dir = repo();
    const git = (...args: string[]) => fixtureGit(dir, args);
    git("switch", "-qc", "feature");
    git("add", "src/a.ts");
    git("commit", "-qm", "branch change");
    const { call } = yield* Effect.promise(async () => await harness(dir));

    const seal = Effect.fnUntraced(function* seal(
      session: string,
      input: Parameters<typeof call>[1] = {}
    ) {
      const result = yield* Effect.promise(
        async () =>
          await call(
            "directorate_seal",
            { mode: "deep-audit", ...input },
            "directorate_liaison",
            session
          )
      );

      return yield* sealJson(sealOf(result.content));
    });

    const branch = yield* seal("branch");
    assert.match(
      branch.description,
      /branch 1 commit ahead of main plus local changes/u
    );
    assert.deepEqual(
      branch.files.map((file: { path: string }) => file.path),
      ["src/a.ts", "src/b.ts"]
    );

    yield* writeText(
      globalSettings,
      JSON.stringify({ default_scope: "local" })
    );
    const local = yield* seal("global");
    assert.deepEqual(
      local.files.map((file: { path: string }) => file.path),
      ["src/b.ts"]
    );

    yield* Effect.promise(
      async () =>
        await call(
          "directorate_configure",
          {
            action: "write",
            scope: "project",
            settings: { default_scope: "repository" },
          },
          "build"
        )
    );
    const targetResult = yield* seal("project");
    assert.equal(targetResult.target.kind, "paths");
    const baseShaResult = yield* seal("explicit", { scope: "local" });
    assert.equal(baseShaResult.baseSha, local.baseSha);
    const targetResult2 = yield* seal("target", { target: { kind: "commit" } });
    assert.equal(targetResult2.target.kind, "commit");

    yield* Effect.promise(async () => {
      await assert.rejects(
        runScoped(
          seal("ambiguous", { scope: "branch", target: { kind: "local" } })
        ),
        /Pass either scope or target/u
      );
    });
  })
);

const decodeOptions = Schema.decodeUnknownSync(
  Schema.fromJsonString(SealInputSchema)
);

const commandOptions = (text: string) =>
  decodeOptions(
    /^directorate_seal: (?<options>.+)$/mu.exec(text)?.groups?.["options"]
  );

test(
  "registered review command, named scopes and explicit filters select the same staging boundary",
  scopedTest(function* namedStaging() {
    const dir = repo();
    const path = yield* Path.Path;

    const { call, commands, prompts, S } = yield* Effect.promise(
      async () => await harness(dir)
    );

    fixtureGit(dir, ["add", "src/a.ts"]);
    yield* writeText(path.join(dir, "src/a.ts"), "later\n");
    yield* Effect.promise(
      async () =>
        await call(
          "directorate_configure",
          {
            action: "write",
            scope: "project",
            settings: {
              default_scope: "staged",
              scopes: {
                draft: {
                  scope: "unstaged",
                  paths: ["src"],
                  exclude: ["src/b.ts"],
                },
              },
            },
          },
          "build"
        )
    );
    const review = present(commands.get("directorate-review"));
    yield* hostResult(review.execute.bind(review), {
      delivery: "queue",
      prompt: {
        text: '--plan --scope draft --path "src/a.ts" --exclude tmp --include-untracked check callers',
      },
      sessionID: Session.ID.make(S("scope")),
    });
    const { text } = present(prompts.at(-1));
    const selection = commandOptions(text);
    assert.deepEqual(selection, {
      scope: "draft",
      paths: ["src/a.ts"],
      exclude: ["tmp"],
      includeUntracked: true,
      plan: true,
    });
    assert.match(text, /<user_request>\ncheck callers\n/u);

    const open = Effect.fnUntraced(function* open(
      session: string,
      input: Parameters<typeof call>[1] = {}
    ) {
      const result = yield* Effect.promise(
        async () =>
          await call("directorate_seal", input, "directorate_liaison", session)
      );

      return yield* sealJson(sealOf(result.content));
    });

    for (const [session, input, expected] of [
      ["unknown", { scope: "unknown" }, /Unknown review scope/u],
      [
        "widen",
        { scope: "draft", paths: ["other.ts"] },
        /outside the selected target/u,
      ],
      [
        "untracked",
        { scope: "staged", includeUntracked: true },
        /working-tree destination/u,
      ],
      [
        "mixed",
        { scope: "draft", target: { kind: "local" } },
        /either scope or target/u,
      ],
    ] as const) {
      yield* Effect.promise(async () => {
        await assert.rejects(
          call("directorate_seal", input, "directorate_liaison", session),
          expected
        );
      });
    }

    const planned = yield* open("planned", selection);
    assert.ok(planned.planning);
    assert.ok(planned.target.fromIndex);
    assert.deepEqual(planned.target.paths, ["src/a.ts"]);
    assert.deepEqual(planned.target.exclude, ["src/b.ts", "tmp"]);
    assert.deepEqual(
      planned.files.map((f) => f.path),
      ["src/a.ts"]
    );
    const staged = yield* open("default");
    assert.equal(staged.postImage, "index");
    assert.deepEqual(
      staged.files.map((f) => f.path),
      ["src/a.ts"]
    );

    const draft = yield* open("named", {
      scope: "draft",
      includeUntracked: true,
    });

    assert.deepEqual(
      draft.files.map((f) => f.path),
      ["src/a.ts"]
    );
    assert.equal(draft.target.fromIndex, true);
    assert.deepEqual(draft.target.exclude, ["src/b.ts"]);
    assert.deepEqual(draft.target.paths, ["src"]);

    fixtureGit(dir, ["switch", "-qc", "feat"]);
    fixtureGit(dir, ["commit", "-qm", "staged change"]);

    const committed = yield* open("committed", {
      scope: "committed",
      paths: ["src"],
    });

    assert.equal(committed.postImage, "commit");
    assert.deepEqual(
      committed.files.map((f) => f.path),
      ["src/a.ts"]
    );
  })
);

test(
  "the plugin registers bundled review agents and skill without discovery files",
  scopedTest(function* registersBundledAssets() {
    const path = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;

    const { agents, skills, tools } = yield* Effect.promise(
      async () => await harness(repo())
    );

    for (const [id, mode, hidden] of [
      ["directorate_liaison", "all", false],
      ["directorate_auditor", "subagent", true],
      ["directorate_seat", "subagent", true],
      ["directorate_compliance", "subagent", true],
    ] as const) {
      const agent = present(agents.get(id));
      assert.equal(agent.mode, mode, id);
      assert.equal(agent.hidden, hidden, id);
      assert.ok(agent.system?.startsWith("# ") === true, id);
    }

    const skill = skills.get("directorate-lenses");
    assert.ok(skill);
    assert.equal(skill.autoinvoke, false);
    assert.match(skill.content, /^# Directorate lenses/u);
    assert.ok(
      (yield* fs.stat(path.join(skill.path, "../references/triage.md")))
        .type === "File"
    );

    // Verify bundled skill conforms to agentskills.io constraints and stays in sync with LENSES.
    const rawSkill = yield* fs.stream(skill.path).pipe(
      Stream.decodeText(),
      Stream.runFold(
        () => "",
        (text, part) => text + part
      )
    );

    const lines = rawSkill.split(/\r?\n/u);
    assert.ok(lines.length < 500, `SKILL.md is ${lines.length} lines (<500)`);
    const fmMatch = /^---\r?\n(?<yaml>[\s\S]*?)\r?\n---\r?\n/u.exec(rawSkill);
    assert.ok(
      (fmMatch?.groups?.["yaml"]?.length ?? 0) > 0,
      "SKILL.md has YAML frontmatter"
    );

    const PortableFrontmatter = Schema.Struct({
      "allowed-tools": Schema.optionalKey(Schema.String),
      compatibility: Schema.optionalKey(Schema.String),
      description: Schema.String,
      license: Schema.optionalKey(Schema.String),
      metadata: Schema.optionalKey(
        Schema.Record(
          Schema.String,
          Schema.Union([Schema.String, Schema.Boolean])
        )
      ),
      name: Schema.String,
    });

    const fm = Schema.decodeUnknownSync(PortableFrontmatter)(
      Result.getOrThrow(Yaml.parse(present(fmMatch?.groups?.["yaml"]))),
      { onExcessProperty: "error" }
    );

    assert.equal(fm.name, path.basename(path.dirname(skill.path)));
    assert.ok(fm.description.length >= 1 && fm.description.length <= 1024);
    assert.doesNotMatch(fm.description, /[<>]/u);

    const refDir = path.join(path.dirname(skill.path), "references");

    const refFiles = (yield* fs.readDirectory(refDir))
      .filter((f) => f.endsWith(".md"))
      .toSorted();

    const ledgerAdd = present(tools.get("directorate_ledger_add"));
    const { schema: toolInput } = Schema.toJsonSchemaDocument(ledgerAdd.input);

    const { properties } = Schema.decodeUnknownSync(
      Schema.Struct({
        properties: Schema.Struct({
          lens: Schema.Struct({ enum: Schema.Array(Schema.String) }),
        }),
      })
    )(toolInput);

    const expectedRefs = [...properties.lens.enum, "triage"]
      .map((n) => `${n}.md`)
      .toSorted();

    assert.deepEqual(
      refFiles,
      expectedRefs,
      "references cover the tool's advertised lenses and triage"
    );

    for (const file of refFiles) {
      assert.ok(
        skill.content.includes(`references/${file}`),
        `SKILL.md links references/${file}`
      );
    }
  })
);

test(
  "bundled registration preserves existing agent and skill overrides",
  scopedTest(function* preservesBundledOverrides() {
    const path = yield* Path.Path;
    const dir = repo();

    const agent: Types.DeepMutable<Agent.Info> = {
      ...Agent.Info.default(Agent.ID.make("directorate_liaison")),
      system: "Custom review instructions",
    };

    const skill = Skill.Info.make({
      autoinvoke: true,
      content: "Custom lens instructions",
      id: Skill.ID.make("directorate-lenses"),
      name: Skill.Name.make("Custom lenses"),
      path: Skill.Info.fields.path.make(path.join(dir, "SKILL.md")),
    });

    const { agents, skills } = yield* Effect.promise(
      async () =>
        await harness(dir, undefined, undefined, undefined, {
          agent,
          skill,
        })
    );

    assert.deepEqual(agents.get(agent.id), agent);
    assert.deepEqual(skills.get(skill.id), skill);
    assert.deepEqual([...agents.keys()].toSorted(), [
      "directorate_auditor",
      "directorate_compliance",
      "directorate_liaison",
      "directorate_seat",
    ]);
  })
);

test(
  "directorate_export archives every generation and available session trace for one seal",
  scopedTest(function* archivesGenerations() {
    const path = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;
    const dir = repo();

    const { call, prompts, requests, S } = yield* Effect.promise(
      async () => await exportHarness(dir)
    );

    const { content } = yield* Effect.promise(
      async () =>
        await call("directorate_seal", {
          target: { kind: "local" },
        })
    );

    const id = sealOf(content);
    const reviewDir = path.join(state, id);
    const oldOwner = SessionIdSchema.make(S("old-lead"));
    // A legacy review can still contain artifacts from several generations.
    yield* fs.copy(
      path.join(reviewDir, "diff.patch"),
      path.join(reviewDir, "diff.g1.patch")
    );
    yield* fs.copy(
      path.join(reviewDir, "snapshot"),
      path.join(reviewDir, "snapshot.g1")
    );
    yield* fs.writeFileString(
      path.join(reviewDir, "snapshot.g1", "src/a.ts"),
      "export const a = 3\n"
    );
    const child = S("seat");
    const absent = S("missing");
    const s = yield* sealJson(id);

    const run = {
      agent: "directorate_seat",
      call: CallIdSchema.make("call-1"),
      prompt: "private prompt",
      startedAt: s.createdAt,
    } as const;

    yield* fs.writeFileString(
      path.join(reviewDir, "seal.json"),
      yield* Schema.encodeEffect(SealJson)(
        Seal.make(
          Struct.assign(s, {
            children: [
              new Dispatch({ ...run, session: child, status: "completed" }),
              new Dispatch({
                ...run,
                call: CallIdSchema.make("call-2"),
                session: child,
                status: "completed",
              }),
              new Dispatch({
                ...run,
                call: CallIdSchema.make("call-3"),
                session: absent,
                status: "completed",
              }),
            ],
            gen: 1,
            previousOwnerSessions: [oldOwner],
            reportedAt: s.createdAt,
          })
        )
      )
    );
    yield* fs.writeFileString(
      path.join(reviewDir, "report.md"),
      "# Saved Directive\n"
    );
    yield* fs.writeFileString(
      path.join(reviewDir, ".directorate-write-orphan"),
      "not a review artifact"
    );

    const invoke = async (seal: string) =>
      await call("directorate_export", { seal }, "build", "requester");

    yield* Effect.promise(async () => {
      await assert.rejects(
        invoke("directorate-../outside"),
        /Unknown seal id/u
      );
    });
    const exported = yield* Effect.promise(async () => await invoke(id));
    assert.deepEqual(requests.at(-1), {
      action: "directorate_export",
      resources: [id],
    });

    const output = path.join(state, "exports");
    const archives = yield* fs.readDirectory(output);
    assert.equal(archives.length, 1, "staging directory is cleaned up");
    const archive = path.join(output, present(archives[0]));

    const files = yield* readArchive(archive);
    const unzip = (name: string) => present(files.get(name));

    if (process.platform !== "win32") {
      assert.equal((yield* fs.stat(archive)).mode % 0o1000, 0o600);
    }

    const manifest = readManifest(unzip("manifest.json"));
    assert.equal(manifest.seal, id);
    assert.deepEqual(manifest.missingArtifacts, []);
    assert.deepEqual(
      manifest.sessions.map((session: { id: string }) => session.id),
      [S("lead"), oldOwner, child, absent]
    );
    assert.match(
      present(manifest.sessions.at(-1)?.error),
      /Could not export transcript or event log/u
    );
    assert.deepEqual(manifest.artifacts, [
      "seal/diff.g1.patch",
      "seal/diff.patch",
      "seal/ledger.json",
      "seal/report.md",
      "seal/seal.json",
      "seal/snapshot",
      "seal/snapshot.g1",
    ]);
    assert.equal(unzip("seal/report.md"), "# Saved Directive\n");
    assert.match(unzip("seal/snapshot/src/a.ts"), /a = 2/u);
    assert.match(unzip("seal/snapshot.g1/src/a.ts"), /a = 3/u);
    assert.match(unzip(`sessions/${child}.json`), /private transcript/u);
    assert.match(unzip(`sessions/${child}.sse`), /session\.created/u);
    assert.match(exported.content, /unredacted.*Nothing was uploaded/u);
    assert.equal(prompts.length, 0);
  })
);

test(
  "/directorate-export forwards the request and the agent can list review dates across linked worktrees",
  scopedTest(function* listsLinkedWorktrees() {
    const path = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;
    const dir = repo();
    const linked = path.join(dir, "linked workspace");
    fixtureGit(dir, ["worktree", "add", "-q", "--detach", linked]);

    const { call, commands, prompts, S } = yield* Effect.promise(
      async () => await harness(dir)
    );

    const { content } = yield* Effect.promise(
      async () =>
        await call("directorate_seal", {
          target: { kind: "local" },
        })
    );

    const first = sealOf(content);
    const template = yield* sealJson(first);

    const now = yield* DateTime.now;

    const seed = Effect.fnUntraced(function* seed(
      suffix: string,
      location: string,
      daysAgo: number
    ) {
      const id = SealIdSchema.make(`directorate-20261025000000-${suffix}`);
      const directory = path.join(state, id);

      const createdAt = DateTime.subtract(now, {
        days: daysAgo,
      });

      yield* fs.makeDirectory(directory);
      yield* fs.writeFileString(
        path.join(directory, "seal.json"),
        yield* Schema.encodeEffect(SealJson)(
          Seal.make(
            Struct.assign(template, {
              createdAt,
              id,
              ownerSession: undefined,
              repo: fixtureGit(location, [
                "rev-parse",
                "--show-toplevel",
              ]).trim(),
            })
          )
        )
      );
      yield* fs.writeFileString(
        path.join(directory, "diff.patch"),
        `patch for ${id}`
      );

      return id;
    });

    const recent = yield* seed("000001", dir, 24);
    const worktree = yield* seed("000002", linked, 5);
    const old = yield* seed("000003", dir, 40);
    const unrelated = yield* seed("000004", repo(), 5);
    yield* fs.writeFileString(
      path.join(state, first, "seal.json"),
      yield* Schema.encodeEffect(SealJson)(
        Seal.make(Struct.assign(template, { ownerSession: undefined }))
      )
    );

    const exportCommand = present(commands.get("directorate-export"));

    const invoke = (text: string) =>
      hostResult(exportCommand.execute.bind(exportCommand), {
        delivery: "queue",
        prompt: { text },
        sessionID: Session.ID.make(S("requester")),
      });

    const request = "everything in this project in the last month";
    yield* invoke(request);
    assert.equal(prompts.length, 1);
    const submitted = present(prompts[0]);
    assert.ok(
      submitted.text.endsWith(`<user_request>\n${request}\n</user_request>`)
    );
    assert.match(submitted.text, /more than 3 reviews.*confirm/u);
    assert.match(
      submitted.text,
      /directorate_export once per matching seal ID/u
    );
    assert.match(submitted.text, /Do not open, attach, or upload/u);

    const list = async (before?: string) => {
      const result = await call(
        "directorate_export_list",
        before !== undefined && before !== "" ? { before } : {},
        "build",
        "requester"
      );

      return readPage(result.content);
    };

    const page = yield* Effect.promise(async () => await list());
    const ids = page.reviews.map((review: { seal: string }) => review.seal);
    assert.deepEqual(new Set(ids), new Set([first, recent, worktree, old]));
    assert.ok(!ids.includes(unrelated));
    assert.ok(
      page.reviews.every((review: { createdAt: string }) =>
        Number.isFinite(Date.parse(review.createdAt))
      )
    );
    const earlier = yield* Effect.promise(async () => await list(worktree));

    assert.deepEqual(
      earlier.reviews.map((review: { seal: string }) => review.seal),
      [recent]
    );
  })
);

test(
  "directorate_export lists the owner's reads under its session, not as a missing session",
  scopedTest(function* archivesOwnerReads() {
    const path = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;
    const dir = repo();

    const { call, S } = yield* Effect.promise(
      async () => await exportHarness(dir)
    );

    const { content } = yield* Effect.promise(
      async () =>
        await call("directorate_seal", {
          target: { kind: "local" },
        })
    );

    const id = sealOf(content);
    yield* Effect.promise(
      async () => await call("directorate_diff", { seal: id })
    );
    assert.ok(
      (yield* sealJson(id)).regions.some((r) => r.readBy.includes("owner"))
    );

    const exported = yield* Effect.promise(
      async () =>
        await call("directorate_export", { seal: id }, "build", "requester")
    );

    const output = path.join(state, "exports");
    const archives = yield* fs.readDirectory(output);

    const archive = path.join(
      output,
      present(archives.find((name) => name.startsWith(`${id}-`)))
    );

    const files = yield* readArchive(archive);
    const manifest = readManifest(present(files.get("manifest.json")));

    assert.deepEqual(manifest.sessions, [
      {
        id: S("lead"),
        log: `sessions/${S("lead")}.sse`,
        transcript: `sessions/${S("lead")}.json`,
      },
    ]);
    assert.doesNotMatch(exported.content, /unavailable/u);
  })
);

test(
  "directorate_export_list pages by nextBefore through every review once, newest first",
  scopedTest(function* pagesRetainedHistory() {
    const path = yield* Path.Path;
    const dir = repo();
    const { call } = yield* Effect.promise(async () => await harness(dir));

    const { content } = yield* Effect.promise(
      async () =>
        await call("directorate_seal", {
          target: { kind: "local" },
        })
    );

    const first = sealOf(content);
    const template = yield* sealJson(first);

    const seeded = Array.from({ length: EXPORT_PAGE_SIZE + 2 }, (_, n) =>
      SealIdSchema.make(
        `directorate-20261026000000-e${n.toString(16).padStart(5, "0")}`
      )
    );

    for (const id of seeded) {
      yield* writeText(
        path.join(state, id, "seal.json"),
        yield* Schema.encodeEffect(SealJson)(
          Seal.make(Struct.assign(template, { id, ownerSession: undefined }))
        )
      );
    }

    // Each page needs the previous page's cursor, so walk them one at a time.
    const walk = async (before?: string): Promise<string[][]> => {
      const result = await call(
        "directorate_export_list",
        before !== undefined && before !== "" ? { before } : {},
        "build",
        "requester"
      );

      const page = readPage(result.content);
      const ids = page.reviews.map((review: { seal: string }) => review.seal);

      return page.nextBefore === undefined
        ? [ids]
        : [ids, ...(await walk(page.nextBefore))];
    };

    const pages = yield* Effect.promise(async () => await walk());

    assert.ok(pages.length > 1, "the retained history needs a continuation");
    assert.deepEqual(pages.flat(), [first, ...seeded].toSorted().toReversed());
  })
);

test("/directorate-review forwards free-form requests and only offers setup questions for a bare command", async () => {
  const { commands, prompts, S } = await harness(repo());
  const review = commands.get("directorate-review");
  assert.ok(review);

  const sessionID = Session.ID.make(S("lead"));

  const text =
    "Review PR #123 with one model.\nFocus on migrations; skip generated files.\n\n ";

  const files = [{ uri: "file:///tmp/context.md" }];
  await runPromise(
    hostResult(review.execute.bind(review), {
      delivery: "queue",
      prompt: { files, text },
      sessionID,
    })
  );

  assert.equal(prompts.length, 1);
  const [submitted] = prompts;
  assert.ok(submitted);
  assert.equal(submitted.sessionID, sessionID);
  assert.equal(submitted.delivery, "queue");
  assert.deepEqual(submitted.files, files);
  assert.ok(
    submitted.text.startsWith(
      `<user_request>\n${text}\n</user_request>\n\nStart a Directorate code review using the <user_request> above.`
    )
  );
  assert.match(
    submitted.text,
    /Let the Liaison choose a profile from its descriptions unless the user selected one/u
  );
  assert.doesNotMatch(
    submitted.text,
    /use the question tool to offer the profile/u
  );
  assert.match(
    submitted.text,
    /Dispatch directorate_liaison with the user's request/u
  );

  await runEach(["", " \n\t"], async (blank) => {
    await runPromise(
      hostResult(review.execute.bind(review), {
        delivery: "queue",
        prompt: { text: blank },
        sessionID,
      })
    );
    assert.match(
      prompts.at(-1)?.text ?? "",
      /^Start a Directorate code review\./u
    );
    assert.match(prompts.at(-1)?.text ?? "", /omit both target and scope/u);
    assert.match(
      prompts.at(-1)?.text ?? "",
      /use the question tool to offer the profile/u
    );
  });

  await runPromise(
    hostResult(review.execute.bind(review), {
      delivery: "queue",
      prompt: { text: "--scope local focus on tests" },
      sessionID,
    })
  );
  const scopedWithFocus = prompts.at(-1)?.text ?? "";
  assert.ok(
    scopedWithFocus.startsWith(
      "<user_request>\nfocus on tests\n</user_request>\n\nStart a Directorate code review using the <user_request> above."
    )
  );
  assert.deepEqual(commandOptions(scopedWithFocus), { scope: "local" });

  await runPromise(
    hostResult(review.execute.bind(review), {
      delivery: "queue",
      prompt: { text: "--scope local" },
      sessionID,
    })
  );
  const scopedBare = prompts.at(-1)?.text ?? "";
  assert.match(scopedBare, /^Start a Directorate code review\./u);
  assert.doesNotMatch(scopedBare, /<user_request>/u);
  assert.doesNotMatch(
    scopedBare,
    /use the question tool to offer the profile/u
  );
  assert.deepEqual(commandOptions(scopedBare), { scope: "local" });

  const count = prompts.length;
  await assert.rejects(
    runPromise(
      hostResult(review.execute.bind(review), {
        delivery: "queue",
        prompt: { text: "--scope nonsense" },
        sessionID,
      })
    ),
    /Use --scope branch/u
  );
  assert.equal(prompts.length, count);

  await runPromise(
    hostResult(review.execute.bind(review), {
      delivery: "queue",
      prompt: {
        text: "--recheck directorate-20260101000000-abcdef focus on the lock",
      },
      sessionID,
    })
  );
  const recheck = prompts.at(-1)?.text ?? "";
  assert.ok(
    recheck.startsWith(
      "<user_request>\nfocus on the lock\n</user_request>\n\nRe-check `directorate-20260101000000-abcdef` after fixes"
    )
  );
  assert.match(recheck, /send that session a follow-up/u);
  assert.deepEqual(commandOptions(recheck), {
    recheck: "directorate-20260101000000-abcdef",
  });

  await runEach(
    [
      "--plan --recheck directorate-20260101000000-abcdef",
      "--recheck=directorate-20260101000000-abcdef --plan",
    ],
    async (flags) => {
      await runPromise(
        hostResult(review.execute.bind(review), {
          delivery: "queue",
          prompt: { text: `${flags} inspect retries` },
          sessionID,
        })
      );
      const planned = present(prompts.at(-1)).text;
      assert.deepEqual(commandOptions(planned), {
        recheck: "directorate-20260101000000-abcdef",
        plan: true,
      });
      assert.match(planned, /<user_request>\ninspect retries\n/u);
      assert.match(planned, /same Liaison session/u);
    }
  );

  const submittedCount = prompts.length;

  await runEach(
    [
      "--plan --recheck=oops",
      "--recheck directorate-invalid --plan",
      "--recheck --plan --scope local",
      "--plan --recheck --profile standard",
      "--recheck --plan=false",
      "--plan --recheck --plan",
    ],
    async (invalid) => {
      await assert.rejects(
        runPromise(
          hostResult(review.execute.bind(review), {
            delivery: "queue",
            prompt: { text: invalid },
            sessionID,
          })
        ),
        /Use --recheck alone/u
      );
    }
  );

  assert.equal(prompts.length, submittedCount);

  await runPromise(
    hostResult(review.execute.bind(review), {
      delivery: "queue",
      prompt: { text: "--recheck" },
      sessionID,
    })
  );
  assert.match(
    prompts.at(-1)?.text ?? "",
    /^Re-check the latest Directive after fixes\./u
  );
  assert.match(
    prompts.at(-1)?.text ?? "",
    /latest reported seal with directorate_ledger_list/u
  );
  await assert.rejects(
    runPromise(
      hostResult(review.execute.bind(review), {
        delivery: "queue",
        prompt: { text: "--recheck=oops" },
        sessionID,
      })
    ),
    /Use --recheck alone/u
  );
});

test("registered agents receive their role-specific tool permissions", async () => {
  const { agents } = await harness(repo());

  const allowed = (agent: string) => {
    const rules = agents.get(agent)?.permissions;
    assert.ok(rules, `${agent} is registered`);
    assert.deepEqual(
      rules[0],
      { action: "*", effect: "deny", resource: "*" },
      `${agent} denies everything first`
    );
    assert.ok(
      rules.some(
        ({ action, effect, resource }) =>
          action === "skill" &&
          effect === "allow" &&
          resource === "directorate-lenses"
      ),
      `${agent} can load the lens skill`
    );

    // Direct file access reaches only the lens references; code is read through the sealed directorate_* tools.
    for (const { action, resource, effect } of rules) {
      if (
        effect === "allow" &&
        (action === "read" || action === "external_directory")
      ) {
        assert.ok(
          (action === "read" &&
            resource === "*/skills/directorate-lenses/references/*.md") ||
            (action === "external_directory" &&
              resource === "*/skills/directorate-lenses/*"),
          `${agent}: ${action} is limited to the lens skill`
        );
      }
    }

    for (const action of ["webfetch", "websearch"]) {
      assert.deepEqual(
        rules.findLast((rule) => rule.action === action),
        { action, effect: "allow", resource: "*" },
        `${agent}: ${action} is available without per-action approval`
      );
    }

    assert.ok(rules.every((rule) => rule.effect !== "ask"));

    return rules
      .filter(
        ({ action, effect }) =>
          action.startsWith("directorate_") && effect === "allow"
      )
      .map(({ action }) => action)
      .toSorted();
  };

  const read = [
    "directorate_diff",
    "directorate_grep",
    "directorate_history",
    "directorate_ledger_list",
    "directorate_ls",
    "directorate_read",
  ];

  assert.deepEqual(
    allowed("directorate_auditor"),
    [
      ...read.filter((t) => t !== "directorate_ledger_list"),
      "directorate_ledger_add",
      "directorate_map",
      "directorate_note",
    ].toSorted()
  );
  assert.deepEqual(
    allowed("directorate_compliance"),
    [
      ...read,
      "directorate_ledger_return",
      "directorate_ledger_verdict",
    ].toSorted()
  );
  // Seats review independently: they file, but never list the other seats' entries.
  assert.deepEqual(
    allowed("directorate_seat"),
    [
      ...read.filter((t) => t !== "directorate_ledger_list"),
      "directorate_ledger_add",
      "directorate_map",
      "directorate_note",
    ].toSorted()
  );
  assert.deepEqual(allowed("directorate_liaison"), ["directorate_*"]);
});

const readManifest = Schema.decodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      seal: Schema.String,
      missingArtifacts: Schema.Json,
      artifacts: Schema.Json,
      sessions: Schema.Array(
        Schema.Struct({
          id: Schema.String,
          error: Schema.optional(Schema.String),
          log: Schema.optional(Schema.String),
          transcript: Schema.optional(Schema.String),
        })
      ),
    })
  )
);

const readPage = Schema.decodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      reviews: Schema.Array(
        Schema.Struct({ seal: Schema.String, createdAt: Schema.String })
      ),
      nextBefore: Schema.optional(Schema.String),
    })
  )
);
