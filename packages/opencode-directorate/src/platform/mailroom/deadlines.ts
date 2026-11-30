import { Duration } from "effect";

/** How long a tool's command may take, queueing included. */
export const TOOL_DEADLINE = Duration.seconds(120);

/**
 * How long closing an activation waits for its commands in flight to drain and its actors to stop. It caps the closer's
 * wait, not ownership: a writer still committing past it keeps its claim (and this server its lease) until it stops.
 * It caps every other waiter on a writer's stop the same way: an asker waiting for a holder to step down, and the
 * Station waiting for the activation to stand down.
 */
export const CLOSE_DEADLINE = Duration.seconds(30);

/** How long an actor told it is being stopped (`yielding()`) may take to finish what it queued before its Scope closes. */
export const FLUSH_DEADLINE = Duration.seconds(10);
