import { afterEach } from "bun:test";
// What the review test files share: repositories to seal, seal and ledger builders, and the fake gh.
import assert from "node:assert/strict";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import nodePath from "node:path";

import type { Plugin } from "@opencode/plugin/effect";
import { fromPartial } from "@total-typescript/shoehorn";
import { Struct, ConfigProvider, DateTime, Effect, Layer } from "effect";
import type { ChildProcessSpawner } from "effect/process/ChildProcessSpawner";

import { Actor } from "../src/agents/agent.ts";
import { platformLayer } from "../src/composition.ts";
import type { Platform } from "../src/composition.ts";
import { Entry, EntryIdSchema, Verdict } from "../src/ledger/entry.ts";
import { SessionIdSchema } from "../src/platform/host-id.ts";
import type { SessionId } from "../src/platform/host-id.ts";
import { Host } from "../src/platform/host.ts";
import {
  CaptureArtifacts,
  StateRoot,
  Records,
} from "../src/records/records.ts";
import type { Mode } from "../src/review/request.ts";
import { SessionMarkers } from "../src/review/session-ports.ts";
import { BackgroundWrite } from "../src/seal/door.ts";
import { Seal } from "../src/seal/record.ts";
import { Anchor, readerOf, Region } from "../src/seal/region.ts";
import { SealIdSchema } from "../src/seal/seal-id.ts";
import type { SealId } from "../src/seal/seal-id.ts";
import { ReviewDoor } from "../src/seal/sessions.ts";
import { SettingsStore } from "../src/settings/settings.ts";
import {
  cachedGitSpawnerLayer,
  fakeCommandLayer,
} from "./cached-git-spawner.ts";
import { createSeal } from "./capture-fixtures.ts";
import { coldReviewLayer } from "./cold-prep.ts";
import * as Test from "./effect-test.ts";
import {
  fixtureGit,
  initFixtureRepo,
  refreshFixtureIndex,
  repoTemplate,
} from "./git-fixture.ts";
import { runPromise, verifyLogs } from "./logs.ts";

afterEach(verifyLogs);

export const present = <T>(value: T | null | undefined): T => {
  assert.ok(value !== undefined && value !== null, "expected a value");

  return value;
};

export const join = nodePath.join.bind(nodePath);

export const windows = process.platform === "win32";

export const state = mkdtempSync(join(tmpdir(), "directorate-state-"));

const platformWithEnv = (
  env: Record<string, string>,
  spawner: Layer.Layer<ChildProcessSpawner> = cachedGitSpawnerLayer
) =>
  platformLayer.pipe(
    Layer.provide(
      Layer.merge(
        ConfigProvider.layer(ConfigProvider.fromEnvRecord(env)),
        spawner
      )
    )
  );

/** The platform, with seals stored under this suite's temporary state directory. */
export const testPlatform = platformWithEnv({ DIRECTORATE_STATE_DIR: state });

export const scopedReviewTest = Test.scopedTestWith(testPlatform);

export const run = async <A, E>(effect: Effect.Effect<A, E, Platform>) =>
  await runPromise(effect.pipe(Effect.provide(testPlatform)));

export const withGh = (stdout: () => string) => {
  const layer = platformWithEnv(
    { DIRECTORATE_STATE_DIR: state },
    fakeCommandLayer("gh", () => ({ stdout: stdout() }))
  );

  return async <A, E>(effect: Effect.Effect<A, E, Platform>) =>
    await runPromise(effect.pipe(Effect.provide(layer)));
};

// The seal store, as the tests reach it.
export const store = Effect.service(Records);

export const diffFile = (s: Seal) =>
  CaptureArtifacts.use((artifacts) => Effect.succeed(artifacts.diffFile(s)));

/** The session of `lead`, the Liaison these tests seal as. */
const LEAD_SESSION = SessionIdSchema.make("ses_lead");

/** The seal's lead as a reader (a seal sealed outside a session is led by `lead`). */
export const leadOf = (s: Seal) =>
  readerOf(s.ownerSession ?? LEAD_SESSION, s.ownerSession ?? LEAD_SESSION);

export const loadSeal = (id: string) =>
  store.pipe(Effect.flatMap((st) => st.load(SealIdSchema.make(id))));

export const loadLedger = (id: string) =>
  store.pipe(Effect.flatMap((st) => st.loadLedger(SealIdSchema.make(id))));

/** The seal with each region changed by `f`. */
export const regions = (
  s: Seal,
  f: (r: Seal["regions"][number], i: number) => Partial<Seal["regions"][number]>
): Seal =>
  Seal.make(
    Struct.assign(s, {
      regions: s.regions.map((r, i) =>
        Region.make({ ...Struct.assign({}, r), ...f(r, i) })
      ),
    })
  );

export const settingsFile = async (env: Record<string, string>) =>
  await runPromise(
    SettingsStore.use((s) => s.file("global", "/x/repo")).pipe(
      Effect.provide(platformWithEnv(env))
    )
  );

export const stateRoot = async (env: Record<string, string>) =>
  await runPromise(
    Effect.service(StateRoot).pipe(Effect.provide(platformWithEnv(env)))
  );

export const dirs: string[] = [state];

process.on("exit", () => {
  for (const d of dirs) {
    rmSync(d, { force: true, recursive: true });
  }
});

export const g = (dir: string, ...a: string[]) => {
  if (a[0] === "sparse-checkout") {
    refreshFixtureIndex(dir);
  }

  return fixtureGit(dir, a, {
    env: {
      ...process.env,
      GIT_AUTHOR_DATE: process.env["GIT_AUTHOR_DATE"] ?? "2026-01-01T00:00:00Z",
      GIT_COMMITTER_DATE:
        process.env["GIT_COMMITTER_DATE"] ?? "2026-01-01T00:00:00Z",
    },
  });
};

export const MATH =
  "export function div(a: number, b: number) {\n  return a / b\n}\n";

const defaultFiles = {
  "package-lock.json": "{}\n",
  "src/math.ts": MATH,
};

export const write = (dir: string, p: string, c: string | Buffer) => {
  mkdirSync(join(dir, p, ".."), { recursive: true });
  writeFileSync(join(dir, p), c);
};

const repoDir = (): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "directorate-repo-")));
  dirs.push(dir);

  return dir;
};

const commitFixture = (dir: string) => {
  g(dir, "add", ".");
  fixtureGit(dir, ["commit", "-qm", "init"], {
    env: {
      ...process.env,
      GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
      GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
    },
  });
};

export const scratchRepo = Effect.fnUntraced(function* scratchRepo(
  files: Readonly<Record<string, string | Uint8Array>> = defaultFiles
) {
  const dir = yield* Test.makeScratchDir("directorate-repo-", {
    realPath: true,
  });

  initFixtureRepo(dir);
  yield* Test.writeTree(dir, files);
  commitFixture(dir);

  return dir;
});

const templates = new Map<string, () => string>();

export const repo = (
  files: Record<string, string | Buffer> = defaultFiles
): string => {
  const contents = Object.entries(files).toSorted(([a], [b]) =>
    a < b ? -1 : Number(a !== b)
  );

  const hash = new Bun.CryptoHasher("sha256");

  for (const [name, value] of contents) {
    const bytes = Buffer.from(value);
    hash.update(JSON.stringify([name, bytes.length]));
    hash.update(bytes);
  }

  const key = `review-repo:${hash.digest("hex")}`;

  let template = templates.get(key);

  if (template === undefined) {
    template = repoTemplate(
      repoDir,
      (dir) => {
        initFixtureRepo(dir);

        for (const [file, content] of Object.entries(files)) {
          write(dir, file, content);
        }

        commitFixture(dir);
      },
      key
    );
    templates.set(key, template);
  }

  return template();
};

export const directoryLink = (target: string, link: string) => {
  symlinkSync(target, link, windows ? "junction" : "dir");
};

export const stageLink = (dir: string, file: string, target: string) => {
  if (windows) {
    write(dir, file, target);
    const oid = g(dir, "hash-object", "-w", "--", file).trim();
    g(dir, "update-index", "--add", "--cacheinfo", `120000,${oid},${file}`);

    return;
  }

  symlinkSync(target, join(dir, file));
  g(dir, "add", "--", file);
};

export const makeExecutable = (dir: string, file: string) => {
  if (windows) {
    g(dir, "update-index", "--chmod=+x", "--", file);
  } else {
    chmodSync(join(dir, file), 0o755);
  }
};

export const scout = Actor.make({
  agent: "directorate_auditor",
  session: SessionIdSchema.make("ses_scout"),
});

export const lead = Actor.make({
  agent: "directorate_liaison",
  session: LEAD_SESSION,
});

export const refuter = Actor.make({
  agent: "directorate_compliance",
  session: SessionIdSchema.make("ses_ref"),
});

export const captureLocal = (dir: string, mode: Mode = "standard") =>
  createSeal({ mode, owner: lead, repo: dir, target: { kind: "local" } });

export const local = async (dir: string, mode: Mode = "standard") =>
  await run(captureLocal(dir, mode));

/** Fixture timestamp. */
export const T0 = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");

export const at = (path: string, line: number, side: "new" | "old" = "new") =>
  Anchor.make({
    endLine: line,
    line,
    path,
    side,
  });

export const entry = (id: string, o: Partial<Entry> = {}) =>
  Entry.make({
    anchor: at("src/math.ts", 2),
    consequence: "Infinity",
    createdAt: T0,
    evidence: ["src/math.ts:2"],
    id: EntryIdSchema.make(id),
    kind: "defect",
    lens: "correctness",
    quote: "  return a / b",
    raisedBy: scout,
    severity: "minor",
    status: "open",
    title: `title ${id}`,
    trigger: "b=0",
    verdicts: [],
    ...o,
  });

/** The live Review bureau over a host no write here reaches: the door's commands run on each review's actor. */
export const withBureau = <A, E>(
  effect: Effect.Effect<A, E, Platform | ReviewDoor>
): Effect.Effect<A, E, Platform> =>
  effect.pipe(
    Effect.provide(Layer.fresh(coldReviewLayer)),
    // SAFETY: a background write's door reaches the store and the clock, never the host.
    Effect.provideService(Host, fromPartial<Plugin.Context>({}))
  );

/** A background write through the door that runs `body` before it saves nothing. */
export const doorWrite = <E>(sealId: SealId, body: Effect.Effect<void, E>) =>
  ReviewDoor.use((door) =>
    door.mutate(sealId, BackgroundWrite.make({}), () =>
      body.pipe(Effect.as({ out: undefined }))
    )
  );

// ---------- re-checks ----------
export const confirmedBy = (by: Actor, evidence: string[]) =>
  Verdict.make({
    at: T0,
    by,
    evidence,
    rationale: "",
    severity: "important",
    verdict: "confirmed",
  });

/** The seal a fresh bureau, as after a plugin reload, finds recorded on a session. */
export const recordedBy = (sessionID: SessionId) =>
  SessionMarkers.use((markers) => markers.recordedMarker(sessionID)).pipe(
    Effect.provide(Layer.fresh(coldReviewLayer))
  );
