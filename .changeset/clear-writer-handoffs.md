---
"@rc312/opencode-directorate": minor
---

**Breaking for code that imports the package directly.** The package root (`@rc312/opencode-directorate`) now exports only the default plugin: `platformLayer` and `Platform` are no longer exported. The `./rpc` entry exports only `DirectorateRpc`: the `SettingsView` and `WriteResult` types are no longer re-exported; derive them from `DirectorateRpc` if you need them. Loading the plugin in OpenCode is unaffected.

Make review, ship, and writer handoffs easier to follow and verify without changing the plugin's tools, commands, hooks, or stored data formats. Retain compatibility checks in both directions against the previous release, including reloads with work still in flight.
