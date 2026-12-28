import { Struct, Schema } from "effect";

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
import { FrozenProfileSchema } from "#settings/file.ts";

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
  profile: opt(FrozenProfileSchema),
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
  captured(this: Containment, capture: typeof Captured.Type) {
    return Containment.make(Struct.assign(this, capture));
  }

  withRegions(this: Containment, regions: readonly Region[]) {
    return Containment.make(Struct.assign(this, { regions }));
  }

  withDelta(this: Containment, delta: DeltaNode) {
    return Containment.make(Struct.assign(this, { delta }));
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

  get planning() {
    return this.awaitsIntent && this.intentGate?.proposal !== undefined;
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

  withContainment(this: Seal, containment: Containment) {
    return new Seal(Struct.assign(this, containment));
  }

  withWindow(this: Seal, window: Window) {
    return new Seal(
      Struct.assign(this, {
        budgetMinutes: window.budgetMinutes,
        createdAt: window.createdAt,
        deadline: window.deadline,
      })
    );
  }

  withCustody(this: Seal, custody: Partial<typeof Custody.Type>) {
    return new Seal({ ...Struct.assign({}, this), ...custody });
  }

  withProtocol(this: Seal, protocol: Partial<typeof Protocol.Type>) {
    return new Seal({ ...Struct.assign({}, this), ...protocol });
  }

  withIntent(this: Seal, intent: typeof Intent.Type) {
    return new Seal(Struct.assign(this, intent));
  }

  withLeads(this: Seal, leads: typeof StreamedLeads.Type) {
    return new Seal(Struct.assign(this, leads));
  }

  withDispatches(this: Seal, children: readonly Dispatch[]) {
    return new Seal(Struct.assign(this, { children }));
  }
}

export const SealJson = Schema.fromJsonString(Seal, { space: 2 });
