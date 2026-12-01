# Ship capability boundaries

## One capability set per activation

`registerShip` builds one `shipCapabilities` layer per activation. `ShipReplies` allocates the four reply channels once, and the Office, Desk, and the render commit use that same set. The Desk owns reply policy, the activation's close notification, and the retained command bodies, but has no write authority. Writer hydration uses the shared activation services without replacing the claimed writer's scope. A command job interrupted by writer stop makes no reply attempt; the Office reports stop. A handled hook or seal failure logs before acknowledging, while a command gets its typed exit. A deletion supersedes a command with the typed session-deleted refusal; a superseded hook or seal event acknowledges without that failure. Rendering errors warn before replying with no replacement.

## Retained invocation bodies

The Office retains the body under the exact request ID when constructing the ask event. It forgets every ID it inserted when that ask exits, including on interruption. Manual admission reads the body by request ID. A missing body is a typed `PromptGone` before sending anything. The body is not a reply, a cancellation latch, or writer carryover; reload does not transfer it.

## Guarded writes and Review stamps

The writer holds the process permit and activation-local outstanding-write tracker. An attach first records the seal ID as a guarded attach intent. It then asks the Review door outside that write's uninterruptible region. An interrupted stamp can leave a durable intent for repair. Repair asks the same door before falling back to the seal it finds in Records. The store read of an absent or undecodable attach intent does not invent one. Ship never commits a Seal field directly. The Office exports handover while the actor is live, stops the actor, joins outstanding writes, then allows the claim and lease to go.

## Invocation results

The protocol names input and output for each effect. Evidence invocations echo the exact input and use `None` for a failure already answered by the desk. A successful evidence read may still be absent inside `Some`. The deciding invocation returns a decision, not an Option; the `None` decision has no remaining work. Writer receipts represent a successful `ship:` set, not a proposal, reply delivery, or successful no-op. The render path can reply without a write, and the machine adopts only a returned, newer numbered receipt.
