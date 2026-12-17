# Product language

Use **The Directorate** in prose. The product’s `packages/opencode-directorate/THEME.md` calls the tone **Dial 2.4**. Current UI and report strings take precedence over examples.

Keep tool names literal. Pair unfamiliar labels with plain cues. Reserve overlapping phrases like `<Approved/Tolerated>` for verdicts, sign-offs, alerts and dialogs. Findings state the failure, evidence, impact and remedy in technical language.

- Hold example — “Protocol hold (Coverage) — 2 regions unread. Read them or record why they were skipped.”
- Finding example — “Two simultaneous refreshes invalidate the active session.”

## Identifiers

- `directorate*` tools and `/directorate-review`, `/directorate-configure`, `/directorate-export` commands
- `directorate.jsonc` (`$DIRECTORATE_SETTINGS`), `~/.local/state/opencode-directorate` (`$DIRECTORATE_STATE_DIR`), seal IDs `directorate-YYYYMMDDHHMMSS-<hex6>`

## Agents

| Agent | Title | Role |
| --- | --- | --- |
| `directorate_liaison` | **Liaison** | Lead reviewer. Seals containment, reads all regions, dispatches personnel, issues the Directive. |
| `directorate_auditor` | **Auditor** | Field investigator. Answers one narrow falsifiable question through one lens and files candidates to the dossier. |
| `directorate_seat` | **Directorate Seat** | Independent panel reviewer on its own model under memetic isolation (blind to other Seats' entries). |
| `directorate_compliance` | **Compliance** | Adversarial verifier in a separate session. Assumes claims are `<false/unsubstantiated>` until proven on sealed code. |

## Review terminology

| Concept | Directorate Copy |
| --- | --- |
| Seal (`seal.json`) | **Containment** / **Containment Seal** (`re-contained` after refresh) |
| Code changed after seal | **Containment Drift** (`status: stale`) |
| Ledger (`ledger.json`) | **Dossier** (`dossier (ledger)` where clarity helps) |
| Confirmed / open entries | **Verdict Findings** (verified) / **Unverified Leads** |
| Secret-like withheld files | `[REDACTED] secret-like path: content withheld` |
| Panel models | **Directorate Seats** (`seats k/N` per finding, `memetic isolation intact`) |
| Report (`report.md`) | **Directorate Directive** |
| Unreviewed / excluded section | **Outside Containment (Not Reviewed)** |
| Report gates | `Protocol hold (Coverage \| Seats \| Active Personnel \| Containment Drift \| Unverified Dossier)` |

Only verified entries can become Verdict Findings. Advisory Notes do not set the verdict. A protocol hold can be overridden. The resulting gap must remain visible. A skipped or skimmed region makes coverage partial. Never give a stale or partial review a clean sign-off.

## Budget phases

| Phase | Header | Meaning |
| --- | --- | --- |
| `normal` | `[DIRECTORATE // WINDOW]` | Normal observation and investigation |
| `drain` | `[DIRECTORATE // EVACUATION]` | No new Auditors or Seats. Compliance still allowed |
| `locked` | `[DIRECTORATE // LOCKDOWN]` | Closing tools only. Gates no longer push back |

## Directive verdicts

| Review outcome | Verdict |
| --- | --- |
| Blocking | `<Hold/Blocking — Do Not Merge>` |
| Important | `<Changes Required/Remediation Needed>` |
| Minor | `<Minor Revisions/Tolerated with Notes>` |
| Clean (`complete`) | `<Approved/Tolerated> — No Anomalies Verified` |
| Complete re-check resolving all prior findings, no new issues | `<Approved/Tolerated> — Prior Findings Resolved` |
| No confirmed issues (`partial` / `stale`) | `<Provisional/Incomplete> — No Confirmed Issues` |

## Settings UI

- Scope — `The Directorate // Settings`, `Global Charter`, `Local Jurisdiction (This project)`
- Panel — `Directorate Seats (panel models)`, `Add a Seat…`, `Seat a model on The Directorate`
- Dialogs — `Discard <unsaved/unfiled> changes?`, `<Filed/Saved>`, `Directorate settings <rejected/not saved>`, `not an available chat model on this plane; remove it or pick another.`
