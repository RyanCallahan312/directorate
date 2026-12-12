import { Schema } from "effect";

import { Dispatch } from "#dispatch/run.ts";
import { StreamedLeads } from "#ledger/leads.ts";
import { Count, sortedFields } from "#platform/stored.ts";
import { Gates, Protocol } from "#report/directive.ts";
import { Intent } from "#review/brief.ts";
import { Custody } from "#review/custody.ts";
import { isIterate, ModeSchema } from "#review/request.ts";
import { StoredWindow, Window, windowCheck } from "#review/window.ts";
import { DiffGraphLineage } from "#seal/graph.ts";
import type { DeltaNode } from "#seal/graph.ts";
import { FileEntry, Region } from "#seal/region.ts";
import { SealIdSchema } from "#seal/seal-id.ts";
import {
  isCommitImage,
  isIndexImage,
  PostImageSchema,
  Target,
} from "#seal/target.ts";

const list = Schema.Array;
const opt = Schema.optional;

const Pins = Schema.Struct({
  baseSha: Schema.String,
  baseTip: opt(Schema.String),
  description: Schema.String,
  headSha: Schema.String,
  id: SealIdSchema,
  lensesOff: opt(list(Schema.String)),
  mode: ModeSchema,
  panel: opt(list(Schema.String)),
  postImage: PostImageSchema,
  question: opt(Schema.String),
  recheckOf: opt(SealIdSchema),
  repo: Schema.String,
  target: Target,
});

const Captured = Schema.Struct({
  baseSigs: opt(Schema.Record(Schema.String, Schema.String)),
  deleted: list(Schema.String),
  files: list(FileEntry),
  fingerprint: Schema.String,
  regions: list(Region),
  sigs: opt(Schema.Record(Schema.String, Schema.String)),
});

class Containment extends Schema.Class<
  Containment,
  { readonly brand: unique symbol }
>("directorate/Containment")(
  sortedFields({
    ...Pins.fields,
    ...Captured.fields,
    ...DiffGraphLineage.fields,
    gen: Count,
    refreshes: Count,
  })
) {
  captured(capture: typeof Captured.Type) {
    return Containment.make({ ...this, ...capture });
  }

  withRegions(regions: readonly Region[]) {
    return Containment.make({ ...this, regions });
  }

  withDelta(delta: DeltaNode) {
    return Containment.make({ ...this, delta });
  }
}

export class Seal extends Schema.Class<Seal, { readonly brand: unique symbol }>(
  "directorate/Seal"
)(
  Schema.Struct(
    sortedFields({
      ...Containment.fields,
      ...StoredWindow.fields,
      ...Custody.fields,
      ...Protocol.fields,
      ...Intent.fields,
      ...StreamedLeads.fields,
      children: list(Dispatch),
      ship: opt(Schema.String),
    })
  ).check(windowCheck)
) {
  static open(
    pins: typeof Pins.Type,
    window: Window,
    custody: typeof Custody.Type
  ) {
    return Seal.make({
      ...pins,
      ...custody,
      budgetMinutes: window.budgetMinutes,
      children: [],
      createdAt: window.createdAt,
      deadline: window.deadline,
      deleted: [],
      files: [],
      fingerprint: "",
      gates: Gates.make({}),
      gen: 0,
      refreshes: 0,
      regions: [],
    });
  }

  get pinsIndex() {
    return isIndexImage(this.postImage);
  }

  get baseLabel() {
    if (this.target.fromIndex) {
      return "sealed index";
    }

    return this.target.fromSeal
      ? (this.target.since ?? "earlier seal")
      : this.baseSha.slice(0, 12);
  }

  get headLabel() {
    if (this.pinsIndex) {
      return "sealed index";
    }

    return this.pinsCommit ? this.headSha.slice(0, 12) : "working tree";
  }

  get pinsCommit() {
    return isCommitImage(this.postImage);
  }

  /**
   * Invariant: an iterate review reads the immutable snapshot its lineage node pinned, so an edit after sealing is
   * the next node's delta: filing records it for a re-check to read fresh, without a drift hold.
   */
  get queuesDriftAsDelta() {
    return isIterate(this.mode) && this.delta !== undefined;
  }

  get awaitsIntent() {
    return this.intentGate?.awaiting ?? false;
  }

  get window() {
    return Window.make({
      budgetMinutes: this.budgetMinutes,
      createdAt: this.createdAt,
      deadline: this.deadline,
    });
  }

  get containment() {
    return Containment.make(this);
  }

  withContainment(containment: Containment) {
    return new Seal({ ...this, ...containment });
  }

  withWindow(window: Window) {
    return new Seal({
      ...this,
      budgetMinutes: window.budgetMinutes,
      createdAt: window.createdAt,
      deadline: window.deadline,
    });
  }

  withCustody(custody: Partial<typeof Custody.Type>) {
    return new Seal({ ...this, ...custody });
  }

  withProtocol(protocol: Partial<typeof Protocol.Type>) {
    return new Seal({ ...this, ...protocol });
  }

  withIntent(intent: typeof Intent.Type) {
    return new Seal({ ...this, ...intent });
  }

  withLeads(leads: typeof StreamedLeads.Type) {
    return new Seal({ ...this, ...leads });
  }

  withDispatches(children: readonly Dispatch[]) {
    return new Seal({ ...this, children });
  }
}

export const SealJson = Schema.fromJsonString(Seal, { space: 2 });
