# Composition-root contracts

## Activation entry

`index.ts` builds the plugin Layers in the host's activation scope, registers the feature tools, commands and hooks in order, connects the capability handles, and starts Station. It does not own the review protocol: a Liaison opens containment with `directorate_seal`, works under Review's normal, drain and locked budget phases, and files through the report gates; an armed Review may file after deadline and grace. Auditor, Seat and Compliance registrations supply their distinct roles beside Liaison. This is the composition boundary, not a second owner of those rules.

## Two filing paths

The root gives Binding `registerReport().autoReport` through `reviewTools`. After replacing or abandoning a prior review, Binding awaits that unattended filer; the report capability enters the prior Review's filing operation. Deadline filing is different: the root builds `armedReviewLayer`, so each Review starts armed and its own deadline/grace transition files without invoking the replacement callback. This distinction prevents treating a later report hook as the arming event.

## Binding publication handoff

The two `reviewTools` parameters are actual registration results, `report.autoReport` and `ship.sealed`. Binding uses the first to file an abandoned prior review and offers a committed kickoff or recheck seal to the second after the marker attempt. `Ship.sealed` checks that the notice can apply to an owned parent Ship; offering the seal does not transfer review authority or guarantee that a Ship owns it.

## Ordered host surface and catalog

The contributors publish the tools in fixed order; the resulting ordered definitions are part of the prompt prefix and compared with the stored surface. `bindHostAdapter().tools` collects and declares the catalog before it returns the host tool transform. Dispatch, Review prefix and Access registrations follow the transform. The older claim that this happens before _any hook registers_ was false even on `sem-base`: `registerShip` installs its idle and context callbacks before collecting the tool list. Catalog publication precedes Station start and hence any activation serving, not every hook installation.

## Station startup and live delivery

The root supplies lease acquire, loss and holder lookup, the boot duties, and one host tap, after host registration. Boot runs `bootOpen` from `ReviewStartup`, `ship.bootRunning`, `seal.repairPendingIntents`, then best-effort Records GC. Station owns the grant, supervision and shutdown. The boot and tap regions are parallel under an active grant: a first host pull can occur while Review boot is held. On an eligible live event, Station first replays owed Review events, then deduplicates and runs the Ship share before the Review share. This is order on the same event, not a guarantee that a detached actor write settles before an unrelated event.

## First subscription and reopened gap

On first subscription the root runs only the `gap` from `ReviewStartup`. Boot separately adopts eligible running Ships; a Ship writer has its own watch rather than receiving a redundant startup gap. That does not mean all boot recovery waits for a watch: the Ship can already start with attach work, an owed reconciliation, or recovery due on a new process boot. When a subscription reopens, the root first runs `ship.gap` over the local running inventory and live keys, then the Review gap. The Ship effect marks recovery due or puts it on its way; completion of the gap does not join every Ship writer's reconciliation.

## Platform layer lifetime

`platformLayer` is the one published Node recipe used by activation and library tests. Building it creates one Mailroom for that activation; it shares native process-wide Claims state with other builds, not their actors or Effects. The Node layer honors ambient filesystem and spawner overrides. The public `Platform` type follows the same recipe's output.

## Activation scope and request context

`Layer.build` ties activation resources to the host's plugin scope. The root provides the built context to registration; the adapter captures those services for tool and hook bodies and supplies them when called. An incoming host request does not replace captured plugin capabilities, such as Host and ToolCatalog. This is not context isolation: Effect merges the supplied context with the live invocation context and captured keys take precedence; uncaptured invocation values may remain. Station separately receives its duties at `start`, and its Mailroom closes the lease only after writers drain. Host-first and Mailroom-first tap unregistration have separate finalizers, not separate platform builds.

## Missed-share recovery

When a live share fails or runs past its budget, Station schedules recovery for that share. The root chooses one leg. A Ship miss uses only the session named by the event, not its parent or the fleet; if the session cannot be decoded, the Ship leg has no target. A Review miss uses the event's required session and optional parent, in that order. Dispatch resolves each name to the Review it is bound to or works on, drops unresolved names, and delivers recovery once per distinct seal. An invalid name invalidates the Review selection; an absent parent does not. Both legs use real writer recovery from the host record, not a replay of the failed payload as a successful live share.

The named Ship overrun witness checks target recovery without a fleet scan. The failed Review share witness records the actual selector exit, then checks both selected writers recover durably while a bystander stays running. An empty selector result is distinct from skipping that selector, and correct selection is distinct from delivering the second recovery.
