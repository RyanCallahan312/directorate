# OpenCode tool context witness

`trace.json` is a **version compatibility** fixture. It comes from the published `@opencode/core@2.4.4` runtime (OpenCode tag `v2.4.4`, commit `5b84793faccfc258d866080ae3d9bdc3586c6ae9`). `capture.mjs` registers a tool and invokes it through the production `Tool.Service.snapshot().execute` path in `packages/core/src/tool.ts`. The registry supplies the context; the probe observes it in the executor. The invocation omits the optional progress observer, so this checks the host's default `progress` callback, not UI progress delivery. It observes `tool.call` without calling a nested tool: the Directorate fake intentionally rejects nested calls.

Refresh from the repository root:

```sh
bun run packages/opencode-directorate/test/host-tool-context/refresh.ts
```

Refresh installs the pinned packages from npm in a temporary directory and captures the observation without credentials, server startup, or model calls. Normal tests need only the committed trace; they don't install or launch OpenCode. They register the same probe with the shared fake and invoke it through the fake's normal tool call. Removing `...stubToolContext` from that invocation makes the assertion fail on `tool` and `progress`, even with the correct `app.version`.
