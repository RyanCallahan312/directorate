import type { SessionInbox } from "@opencode/schema/session-inbox";
import type { SessionMessage } from "@opencode/schema/session-message";

export type InboxItem = SessionInbox.User | SessionInbox.Synthetic;

export type HistoryEntry = InboxItem | SessionMessage.Idle;

export interface HostInboxOptions {
  /**
   * What an admission is deduplicated against: every input the host holds, queued or promoted (OpenCode's inbox), or
   * only the inputs still queued, so an input delivered or cancelled is queued again if it is admitted again (the Ship
   * property's host).
   */
  readonly dedupe: "held" | "queued";
}

/**
 * The fake host's inbox and each session's history as the host projects it. The inbox holds pending and promoted
 * inputs, in order; `queued` the ones still waiting to be delivered or cancelled, oldest first. History is what promotion
 * and settled turns leave in a session: its inputs, and an idle marker for every turn that settled.
 */
export const hostInbox = ({ dedupe }: HostInboxOptions) => {
  const items: InboxItem[] = [];
  const queued = new Set<string>();
  const history = new Map<string, HistoryEntry[]>();

  const get = (id: string | undefined) => items.find((item) => item.id === id);

  const list = (sessionID: string) => history.get(sessionID) ?? [];

  /** Holds and queues `item`, in place of an input with its ID. */
  const put = (item: InboxItem) => {
    const at = items.findIndex(({ id }) => id === item.id);

    if (at === -1) {
      items.push(item);
    } else {
      items[at] = item;
    }

    queued.add(item.id);
  };

  return {
    /**
     * The first admission of an ID wins: the item the host already holds (or, deduplicating against the queue, still
     * queues), or `item`, now held and queued.
     */
    admit: (item: InboxItem) => {
      const held =
        dedupe === "held" || queued.has(item.id) ? get(item.id) : undefined;

      if (held) {
        return { fresh: false, item: held };
      }

      put(item);

      return { fresh: true, item };
    },
    /** Adds `entry` to the end of a session's history, even an input it already holds. */
    append: (sessionID: string, entry: HistoryEntry) => {
      history.set(sessionID, [...list(sessionID), entry]);
    },
    /** Takes a session's next input, preferring steers. The property driver can step admissions in FIFO order. */
    dequeue: (sessionID?: string) => {
      let first: InboxItem | undefined;

      for (const id of queued) {
        const item = get(id);

        if (
          !item ||
          (sessionID !== undefined && item.sessionID !== sessionID)
        ) {
          continue;
        }

        if (sessionID === undefined || item.delivery === "steer") {
          queued.delete(id);

          return item;
        }

        first ??= item;
      }

      if (first) {
        queued.delete(first.id);
      }

      return first;
    },
    cancel: (sessionID: string, id: string) => {
      const at = items.findIndex(
        (item) => item.id === id && item.sessionID === sessionID
      );

      if (at === -1 || !queued.delete(id)) {
        return false;
      }

      items.splice(at, 1);

      return true;
    },
    get,
    /** Whether the host holds an input with this ID, queued or promoted. */
    has: (id: string | undefined) => get(id) !== undefined,
    history,
    items,
    list,
    /** A session's history as `session.context` returns it. */
    messages: (sessionID: string) =>
      list(sessionID).map((entry) =>
        entry.type === "idle"
          ? entry
          : {
              ...entry.payload,
              id: entry.id,
              time: entry.time,
              type: entry.type,
            }
      ),
    /** Promotes an input into its session's history, once. */
    project: (item: InboxItem) => {
      queued.delete(item.id);

      if (!list(item.sessionID).some(({ id }) => id === item.id)) {
        history.set(item.sessionID, [...list(item.sessionID), item]);
      }
    },
    put,
    queued,
  };
};

export type HostInbox = ReturnType<typeof hostInbox>;
