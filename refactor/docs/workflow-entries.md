# Workflow entries

## Which workflow owns the next turn?

Review owns the lifecycle of one review: opening it, keeping its time window, refreshing it, and closing it. `/directorate-review` asks the session to dispatch a Liaison; `directorate_seal` and `directorate_refresh` are the tools the Liaison uses. The Review entry also exposes the session prefix and the operation Ship calls to stamp a seal with its ship link.

Ship owns the sequence across turns in a session. `registerShip` connects that loop to the host. A review turn obtains a Directive; fixes and the re-check happen on separate turns. Finishing the review does not by itself finish Ship: the loop looks for a fresh, complete Directive without findings or unresolved leads, or pauses when it cannot continue. Ship goes back through Review to change a seal; it does not take over the seal's write authority.
