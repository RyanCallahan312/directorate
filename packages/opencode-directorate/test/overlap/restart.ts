import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import nodePath from "node:path";

import { Schema } from "effect";

import { archiveEntries } from "../wire/archive.ts";
import { fixture } from "../wire/cases.ts";
import { report } from "../wire/pair.ts";
import type { PairChange } from "../wire/protocol.ts";
import { withRestartedWireRevisions } from "../wire/revisions.ts";
import { withWorkerRoot } from "./worker.ts";

const join = nodePath.join.bind(nodePath);

export const verifyUpgradeRestart = async () => {
  await withWorkerRoot(async (root) => {
    // A filed review with no external session artifacts can export completely
    // from its stored review directory alone.
    const {
      children: _children,
      ownerSession: _ownerSession,
      previousOwnerSessions: _previousOwnerSessions,
      recovery: _recovery,
      regions: _regions,
      ...filed
    } = Schema.decodeSync(
      Schema.fromJsonString(
        Schema.StructWithRest(
          Schema.Struct({
            id: Schema.String,
            children: Schema.Unknown,
            ownerSession: Schema.Unknown,
            previousOwnerSessions: Schema.Unknown,
            recovery: Schema.Unknown,
            regions: Schema.Unknown,
          }),
          [Schema.Record(Schema.String, Schema.Json)]
        )
      )
    )(fixture("seal.json"));

    const seal = JSON.stringify({ ...filed, children: [], regions: [] });
    const ledger = fixture("ledger.json");

    const pair: PairChange = {
      ledger,
      oldLedger: '{"entries":[],"notes":[]}',
      oldSeal: JSON.stringify({ ...filed, children: [], gen: 1, regions: [] }),
      root,
      seal,
      stop: "none",
    };

    await withRestartedWireRevisions(
      AbortSignal.timeout(55_000),
      async (released) => {
        const [write] = await released({ op: "pair-write", pairs: [pair] });
        assert.ok(
          write?.seal !== undefined &&
            write.seal !== null &&
            write.seal !== "" &&
            write.ledger !== undefined &&
            write.ledger !== null &&
            write.ledger !== ""
        );
        assert.equal(write.rejected, false);
        assert.equal(write.journal, null);

        const review = join(root, filed.id);
        mkdirSync(join(review, "snapshot.g2"));
        writeFileSync(join(review, "diff.g2.patch"), "pinned diff\n");

        return { ledger: write.ledger, seal: write.seal };
      },
      async (candidate, written) => {
        const [reopened] = await candidate({
          op: "pair-reopen",
          pairs: [pair],
        });

        assert.ok(reopened);
        // The candidate's boot migration upgraded the released record before reading it.
        assert.deepEqual(JSON.parse(reopened.seal), {
          ...JSON.parse(seal),
          mode: "deep-audit",
        });
        assert.deepEqual(JSON.parse(reopened.ledger), JSON.parse(ledger));
        assert.equal(reopened.report, report);

        const archive = await candidate({ op: "archive-existing", root, seal });
        assert.match(archive.message, /^Exported directorate-/u);
        assert.doesNotMatch(
          archive.message,
          /Some review data was unavailable/u
        );

        const exported = await archiveEntries(archive.file);

        const entries = new Map(
          exported.map(({ bytes, path }) => [
            path,
            Buffer.from(bytes, "base64").toString("utf-8"),
          ])
        );

        // Records rewrites the released seal pretty-printed, changing only its mode.
        assert.equal(
          entries.get("seal/seal.json"),
          JSON.stringify(
            { ...JSON.parse(written.seal), mode: "deep-audit" },
            null,
            2
          )
        );
        assert.equal(entries.get("seal/ledger.json"), written.ledger);
        assert.equal(entries.get("seal/report.md"), report);
        assert.equal(entries.get("seal/diff.g2.patch"), "pinned diff\n");
        assert.equal(entries.get("seal/snapshot.g2/"), "");

        const manifestText = entries.get("manifest.json");
        assert.ok(manifestText !== undefined && manifestText !== "");

        const {
          missingArtifacts,
          reported,
          runsWithoutSession,
          seal: id,
        } = Schema.decodeSync(
          Schema.fromJsonString(
            Schema.Struct({
              missingArtifacts: Schema.Json,
              reported: Schema.Json,
              runsWithoutSession: Schema.Json,
              seal: Schema.String,
            })
          )
        )(manifestText);

        assert.deepEqual(
          { id, missingArtifacts, reported, runsWithoutSession },
          {
            id: filed.id,
            missingArtifacts: [],
            reported: true,
            runsWithoutSession: [],
          }
        );
      }
    );
  });
};
