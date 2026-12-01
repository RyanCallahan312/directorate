# Ship Office

## Activation and writer lifetime

`registerShip` installs one keyed family for its activation. It borrows Host, Mailroom, WriterCarryover, ShipStore, ShipReplies, and the Desk. Hydrated actors share those activation capabilities, but each actor registers in the Pump's claimed writer scope, not the activation scope. The Office doesn't elect a writer or keep a second actor registry: the Mailroom Pump acquires and releases `ship:<sessionID>`. The run's boot, location and PID come from the same activation run; the Mailroom epoch is a separate namespace.

| Baseline capture (`e6e803f`, `office.ts`) | Owner and lifetime |
| --- | --- |
| `host`, `mailroom`, `claims`, `desk`, `replies`, `storage`, `location`, `run` (103–112) | Borrowed; no Office finalizer. ShipReplies allocates one set of four channels per activation, shared by the Office and the Desk. The Desk owns reply policy and invocation bodies. The store determines location ownership. WriterCarryover consumes and leaves process-wide handover. |
| `sent`, `office` (112–118) | One direct counter per activation, shared by render, idle and host event deliveries. Allocated when delivery is requested, not on each evaluation of its Effect. The registered actor family belongs to the Mailroom. |
| `key`, loaded `owned`/`ship`, `intent`, `text`, `left`, `owed`, `actor` (124–184) | One hydration. Load ship, read attach intent, consume the handover text, then consume reconcile debt. No new acquisition or release. |
| `channel`, `requestId`, `reply`, `message`, `brought`, `taken`, `stopped` (214–267) | One delivery. A caller owns the wait, not the admitted actor job. It forgets the channel entry on any exit. |
| `asked` and invocation body (351–373) | One evaluated command. Each ask event retains the body by its exact request ID. The ask finalizer forgets every ID it inserted, including on interruption. No transfer on handover. |
| `runningShips`, boot, gap and reconcile (503–567) | Reusable effects; a scan runs again on each boot/gap. No remembered page, independent subscription or scan fiber. A missing live writer is brought up in the existing Mailroom root only after reconcile debt is marked. |
| Idle and context hooks (409–499, 650–666) | Bound once in the activation, in idle/context order. Hook deadline context and live Ship work are not resources owned by the hooks. |

## Writer handover

Handover crosses module copies as JSON text. An absent handover has an empty queue and no known inbox kinds. An undecodable text still consumes any reconcile marker and independently owes reconciliation. The next writer takes pending host/hook jobs before new arrivals; caller request IDs and command/seal waiters do not cross that boundary. It prepends the in-hand job only when stopped in loading: no write for that job has started. Stopping past loading owes reconciliation instead.

The sequential writer scope unwinds in reverse registration order: export the handover from the live actor, stop the actor, then join writes the actor started even if the earlier wait timed out. Only then can the Pump release the claim and the activation release its lease. Factoring registration must not fork new scopes or move a finalizer across actor creation.

## Asks and status

Commands and newly created seals use the family FIFO ask and its existing channel budgets. An accepted job is not an answer. A successful write precedes its reply; the actor can adopt the receipt after answering. `status` does not ask, acquire authority, write, or wait behind a job. It reads storage within the storage deadline; a successful absence is authoritative. Only a failed or timed-out read falls back to the live actor's committed ship, via its selector.

Seal routing checks the Liaison owner, its owner session, and either the kickoff Ship ID or a recheck before looking up the parent. The parent must have a writer here or a locally owned stored ship. The ask forwards the exact kickoff Ship ID, recheck and scope (including Branch). Sharing the parent is not enough to associate a sibling review with the Ship; the writer checks the exact identity.

## Direct delivery and host shares

Host events, idle and render use direct admission, including while the actor is processing a FIFO job. A miss can observe/bring up a writer before one more direct attempt. The stopped writer isn't reused. The request ID stays `<epoch>:direct:<n>`. `observe` is constructed even if the first attempt succeeds; its Mailroom request ID allocation is therefore unchanged, but the stream runs only on the miss.

Delivery distinguishes unheard, admitted without an answer, and answered. Upon admission it races reply, actor stop and the remaining hook budget; an admitted event belongs to the actor even if the caller leaves. A failed direct reply has the same effect on callers as no reply. An unheard host event fails the Ship share, so Station can request reconciliation. Dispatch still gives Ship its share before Review's share. An event without a local actor or a locally owned record is ignored, except deletion also looks for any decodable stored ship. Movement to this same location is ignored. Session idle notification does not stand in for the idle hook. Shutdown interruption produces no terminal event: OpenCode restores suspended work. Other interruption preserves its reason and exact timestamp; inbox settlement preserves its ID and delivered/cancelled distinction.

## Idle and rendering

Only the idle hook samples the clock once and projects running child observations belonging to the parent. Inbox events consume their completion notices in order. If not served here, a ship with a failed or timed-out idle storage read gets no observation from that hook and remains eligible for watch reconciliation.

Synthetic admission only wakes the Ship; it never waits for the resulting model request. Render uses the live actor or a locally owned running record with a plan. A missed storage deadline leaves the request unchanged. The context hook projects valid message IDs in request order and can replace only the matching user turn, after a real render reply; an unheard or unanswered request changes nothing.

## Boot and event gaps

Boot scans all pages of plugin storage for locally owned, running ships in page order; settled and other locations' records are ignored for this scan. It observes each selected writer with the existing bounded concurrency. Activation refusal fails boot so that Station can repeat it. Other failures warn; they do not turn into activation refusal.

A non-replayed event gap takes the union of live family keys and the same running scan. It rechecks ownership, delivers `RECONCILE` directly to any live writer, and otherwise first marks debt then detaches a bring-up tell in the activation. It does not wait for a missing actor to start or its reconciliation job to finish.
