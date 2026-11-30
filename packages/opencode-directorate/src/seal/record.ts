import { Schema } from "effect";

import { Dispatch } from "../feature/dispatch/lifecycle.ts";
import { Gates, Protocol } from "../feature/report/directive.ts";
import { Count, sortedFields } from "../platform/stored.ts";
import { Custody } from "../workflow/review/custody.ts";
import { ModeSchema } from "../workflow/review/request.ts";
import { ShipIdSchema } from "../workflow/review/ship-link.ts";
import type { ShipId } from "../workflow/review/ship-link.ts";
import {
  StoredWindow,
  Window,
  windowCheck,
} from "../workflow/review/window.ts";
import { FileEntry, Region } from "./region.ts";
import { SealIdSchema } from "./seal-id.ts";
import { isCommitImage, PostImageSchema, Target } from "./target.ts";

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
    gen: Count,
    refreshes: Count,
  })
) {
  repinned(
    ends: Pick<
      typeof Pins.Type,
      "baseSha" | "baseTip" | "description" | "headSha"
    >
  ) {
    return Containment.make({
      ...this,
      ...ends,
      gen: this.gen + 1,
      refreshes: this.refreshes + 1,
    });
  }

  captured(capture: typeof Captured.Type) {
    return Containment.make({ ...this, ...capture });
  }

  withRegions(regions: readonly Region[]) {
    return Containment.make({ ...this, regions });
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
      children: list(Dispatch),
      ship: opt(ShipIdSchema),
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

  get pinsCommit() {
    return isCommitImage(this.postImage);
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

  withDispatches(children: readonly Dispatch[]) {
    return new Seal({ ...this, children });
  }

  withShip(ship: ShipId) {
    return new Seal({ ...this, ship });
  }
}

export const SealJson = Schema.fromJsonString(Seal, { space: 2 });
