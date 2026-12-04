# OpenCode host conformance witness

`trace.json` records behavior from the published `@opencode/core` release pinned in [`../release-pin.ts`](../release-pin.ts). The tests check that the trace, the installed `@opencode/plugin`, and both Directorate test hosts use that release. Normal tests read the committed trace; they don't install or start OpenCode.

| Contract | How the published host is exercised | Compared with |
| --- | --- | --- |
| Plugin activation | `Plugin.Service.activate` builds the real plugin context and activates Directorate's current `src/index.ts`. The probe records successful activation, whether commands and tools register, whether command names omit the slash, and whether the session context and permission hooks register. | Black-box host activating Directorate |
| Command and tool registration and tool execution | A witness plugin registers a fixed command and tool through `ctx.command.transform` and `ctx.tool.transform`. Both are discoverable by their registered names. `Tool.Service.snapshot().execute` passes a decoded argument and supplies the executor's agent, session ID, nonempty call and message IDs, progress callback, and nested tool-call handle. | Black-box name lookup; black-box and Ship property tool dispatch |
| Hook chaining | Two distinct plugins register `session.context` and `permission.evaluate` handlers. Each sees the prior mutation; the trigger returns the original event object. Deactivating the witness plugins removes their hooks. | Black-box hook dispatch and explicit disposal; shared `session.context` mutations in the Ship property host |
| Storage | The loader binds storage to plugin ID. The real SQLite-backed KV service retains values through a plugin revision change, isolates a second plugin writing the same key, and supports removal, sorted prefix scans, and cursor pagination. A scan of 101 matching keys without a limit returns a page of 100 and a final page of one. | Black-box storage across a fresh activation and separate plugin ID; explicit and omitted scan limits on both the black-box and Ship property hosts |
| Instruction entries | The real plugin entry API and SQLite-backed instruction service overwrite, list, and remove an entry without affecting the same key in another session. | Black-box and Ship property instruction entries |
| Inbox, events, and session history | The real inbox and projectors admit a synthetic item, reconcile a pending duplicate, accept the same ID after cancellation, and promote that steer ahead of an earlier queue item. A live `ctx.event.subscribe` receives only matching admissions in order. | The same admission, cancellation, and next-input promotion used by the black-box host, and its filtered event stream and history |

[`../surface.test.ts`](../surface.test.ts) owns Directorate's exact command and tool inventory. When that inventory changes, run `bun test/surface.ts` from the package and review the [`../stored/surface.json`](../stored/surface.json) diff. Refresh the host trace when bumping OpenCode or changing the capture or probes; CI checks their digests:

```sh
bun packages/opencode-directorate/test/host-tool-context/refresh.ts
```

Refresh installs the pinned published packages and the workspace's Effect version into a temporary directory, copies Directorate's current server entry and its bundled files there, and runs the capture with temporary home, state, and configuration paths. The database is in memory. Runtime capture requires no credentials, server startup, or model calls.

The witness seeds two sessions and binds session reads to the real session store; it drives admission and promotion through `SessionInbox`, without starting a session runner. It covers pending and cancelled retries and the resulting history projection. The complete prompt pipeline, batching multiple steers at a boundary, retries after promotion, idle timing, and compaction are outside the comparison. The event probe covers one live filtered subscription; the fakes' acknowledgement, buffering, and dropped-subscription controls are test drivers. Unsubscribe and replay across gaps, event routing across Locations, permission decisions, before/after tool hooks, nested calls, and UI progress delivery are outside the comparison. Storage persistence is across activations sharing a database, not across processes.
