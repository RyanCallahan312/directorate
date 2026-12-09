import { test } from "bun:test";
// A filed Directive reaches the Liaison's caller from the Directive's records: the Liaison ends its answer with the
// Directive's marker, and the caller's model reads the filed Directive in its place, so no model types it out on the way.
import assert from "node:assert/strict";
import path from "node:path";

import { directiveMarker } from "../../src/report/relay-marker.ts";
import { SealIdSchema } from "../../src/seal/seal-id.ts";
import { harness, present, repo, sealOf, state } from "../harness.ts";
import { runPromise } from "../logs.ts";

/** The notice the host leaves in the caller's session when a subagent's round ends with `body`. */
const relayedResult = (child: string, body: string) =>
  `<background-result kind="subagent" sessionID="${child}" state="completed" description="review">\n${body}\n</background-result>`;

test("[case:directive-relay] the Liaison's caller reads the filed Directive verbatim, once, where the Liaison put its marker", async () => {
  const h = await harness(repo());
  const { S, call, context } = h;

  const opened = await call("directorate_seal", { target: { kind: "local" } });
  const seal = sealOf(opened.content);

  await assert.rejects(
    call("directorate_report", { seal }),
    /Protocol hold \(Coverage\)/u
  );

  const filed = await call("directorate_report", {
    approach: "Fits.",
    seal,
  });

  const directive = await Bun.file(path.join(state, seal, "report.md")).text();
  const marker = directiveMarker(SealIdSchema.make(seal));

  assert.match(directive, /Directorate Directive/u);
  assert.ok(filed.content.includes(marker), "the Liaison is handed the marker");

  const notify = (body: string, childID: string, agent: string) =>
    runPromise(
      context.session.synthetic({
        metadata: { agent, childID, source: "subagent", state: "completed" },
        sessionID: S("root"),
        text: relayedResult(childID, body),
      })
    );

  const preface = "Yes: the change is safe to merge once the finding is fixed.";

  await notify(`${preface}\n\n${marker}`, S("lead"), "directorate_liaison");

  assert.equal(
    await h.deliver("root"),
    relayedResult(S("lead"), `${preface}\n\n${directive}`),
    "[assert:relayed-verbatim-once] the caller reads the preface, then the filed Directive verbatim, in place of the marker"
  );

  // Another session's result naming the same seal is not the Liaison's: its marker stays a marker.
  await notify(marker, S("other"), "directorate_liaison");
  assert.equal(
    await h.deliver("root"),
    relayedResult(S("other"), marker),
    "[assert:foreign-marker-left] only the Liaison that filed the Directive relays it"
  );

  // Nor does another agent's result.
  await notify(marker, S("lead"), "explore");
  assert.equal(
    present(await h.deliver("root")),
    relayedResult(S("lead"), marker)
  );
});
