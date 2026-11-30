## Agent roles and launch access

The role registry defines the stable bundled registration order: Liaison, Auditor, Seat, Compliance. Only the Liaison can dispatch the three child roles. Their window rules are all three in normal, Compliance only in drain, and none at lock. Confirmed generic subagents may launch in normal only; the Liaison itself is not a named child. A stored `Actor` is a session and any agent string, allowing historical actors even when they are no longer a registered role.

The permission hook decides only covered harness/dispatch actions. An explicit request agent takes precedence; when absent, the applicable role check may ask the session record within the hook's shared deadline. An unavailable or unknown role is denied only where the role rule applies. For a known Directorate caller or named child, a look-up that times out must fail closed, retryably; no active review found is not an unconfirmed budget. A decision that leaves handling to the host never changes a preexisting denial to an allow. Budget checks rely on the routing service's bounded hinted read, never a store scan.

## Request prefix and budget feedback

Outside roles lose only catalog harness tools. A confirmed locked review adds the static phase notice and keeps only the tools marked for that role at lockdown. The notice uses the Liaison copy if the role is unknown. An unconfirmed Directorate review uses the same conservative tool set for this request alone, with different copy that does not claim the budget is spent. The next request follows what is then confirmed. The tool budget footer includes a ticking remaining-minute count; the phase notice does not, so same-phase prefixes remain stable when only the clock advances.

Prefix shaping is not admission. The host permission assertion and the Review door still govern actual execution. The read-only wait tool's catalog lockdown exemption does not waive owner-only admission or host permission.

## Bundled assets and host overrides

Load all bundled agents in registration order, then the lenses skill. Each asset is read using its file URL, split at the YAML frontmatter, and decoded before any editor transform is installed. Failure at any read, parse or field decode names that asset's path and aborts installation. Validated agents install first; the skill installs second. Each transform preserves its host override and installs only a missing agent ID or skill ID. Each new agent gets copied permission rule objects, and the skill keeps the frontmatter's autoinvoke value. No mutable registration state in the slice survives a reload.

The invalid-skill test runs on `sem-base` and fails if agent transforms install before the skill's decode. The assertion identifies the premature agent edit, not just the failure to load the skill.
