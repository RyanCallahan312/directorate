// Home adoption across two Locations of one process (plan R2, R3), now that the Claims session hints are process-wide
// and no longer decide whose a review is: a review opened in Location A is never adopted by Location B, neither at
// B's boot nor after a gap in B's event stream, even while no writer holds it; it is served by B only on demand, when
// a tool call in B asks for it.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import { Effect, Exit, Scope } from "effect";

import { Claims, reviewClaim } from "../src/platform/claims.ts";
import { SealIdSchema } from "../src/seal/seal-id.ts";
import { reload, repo, sealOf, settled, twoLocations } from "./harness.ts";
import { expectWarnings, runPromise, verifyLogs } from "./logs.ts";

afterEach(verifyLogs);

/** Who holds the review's claim in this process now. */
const holderOf = (seal: string) =>
  runPromise(
    Claims.use((claims) =>
      claims.holderOf(reviewClaim(SealIdSchema.make(seal)))
    ).pipe(Effect.provide(Claims.layer))
  );

test(
  "a review opened in Location A is not adopted or woken by Location B, at boot or after a gap in its events, and is served by B on a direct tool call",
  { timeout: 20_000 },
  async () => {
    expectWarnings(/the host's event stream failed; subscribing again/u);

    const { first, second } = await twoLocations(repo(), repo());

    const sealed = await first.call("directorate_seal", {
      mode: "default",
      target: { kind: "auto" },
    });

    const id = sealOf(sealed.content);
    const opened = await holderOf(id);

    assert.ok(opened, "A's actor holds its review");

    // A closes: the review has no writer anywhere. B boots again meanwhile and adopts none of A's reviews.
    await first.built.run(Scope.close(first.scope, Exit.void));
    assert.equal(await holderOf(id), undefined, "A let it go");

    const b = await reload(second);
    await settled();
    assert.equal(await holderOf(id), undefined, "B's boot left it alone");

    // A gap in B's event stream reconciles B's own reviews only.
    b.bus.drop();
    await b.bus.emit({
      data: { sessionID: b.S("lead") },
      type: "session.idle",
    });
    await settled();
    assert.equal(await holderOf(id), undefined, "B's gap left it alone");

    // A tool call in B asks for it: B's actor serves it now.
    await b.call("directorate_diff", { seal: id });

    const served = await holderOf(id);

    assert.ok(served, "B's actor serves it on demand");
    assert.notEqual(served.epoch, opened.epoch);
  }
);
