import { Auditor, Compliance } from "#agents/agent.ts";
import {
  dispatchQuestion,
  isCompleted,
  isDispatchFailed,
  outstandingDispatches,
} from "#dispatch/run.ts";
import type { Dispatch } from "#dispatch/run.ts";
import { entryIdsIn, isAnswered } from "#ledger/entry.ts";
import type { Ledger } from "#ledger/entry.ts";
import type { Seal } from "#seal/record.ts";

const dispatchKey = (c: Dispatch) =>
  `${c.agent}\0${c.model ?? ""}\0${dispatchQuestion(c)}`;

const decided = (c: Dispatch, ledger: Ledger) => {
  if (c.verification) {
    return c.verification.every(({ id, revision }) => {
      const entry = ledger.entryById(id);

      return entry !== undefined && !entry.isOpen && entry.revision > revision;
    });
  }

  if (!Compliance.is(c.agent) || !/^entries:/imu.test(c.prompt)) {
    return false;
  }

  const ids = entryIdsIn(dispatchQuestion(c));

  return (
    ids.length > 0 &&
    ids.every((id) => ledger.entries.some((e) => e.id === id && !e.isOpen))
  );
};

export const questionText = (text: string) =>
  text.trim().replace(/^question:\s*/iu, "");

const auditorQuestionAnswered = (c: Dispatch, ledger: Ledger) =>
  Auditor.is(c.agent) &&
  ledger.notes.some(
    (n) => isAnswered(n.kind) && questionText(n.text) === dispatchQuestion(c)
  );

export const failedDispatches = (seal: Seal, ledger: Ledger) => {
  const done = new Set<string>();

  return seal.children
    .toReversed()
    .filter((c) => {
      if (isCompleted(c)) {
        done.add(dispatchKey(c));
      }

      return (
        isDispatchFailed(c) &&
        !done.has(dispatchKey(c)) &&
        !decided(c, ledger) &&
        !auditorQuestionAnswered(c, ledger)
      );
    })
    .toReversed();
};

const auditorQuestions = (runs: readonly Dispatch[]) =>
  runs.flatMap((c) => (Auditor.is(c.agent) ? [dispatchQuestion(c)] : []));

export const failedAuditorQuestions = (seal: Seal, ledger: Ledger) =>
  auditorQuestions(failedDispatches(seal, ledger));

export const unansweredQuestions = (seal: Seal, ledger: Ledger) => [
  ...new Set([
    ...auditorQuestions(outstandingDispatches(seal)),
    ...failedAuditorQuestions(seal, ledger),
  ]),
];
