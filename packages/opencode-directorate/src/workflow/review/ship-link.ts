import { Schema } from "effect";

import type { Seal } from "../../seal/record.ts";

export const ShipIdSchema = Schema.String.check(Schema.isUUID()).pipe(
  Schema.brand("ShipId")
);

export type ShipId = typeof ShipIdSchema.Type;

export const asShipId = Schema.decodeUnknownOption(ShipIdSchema);

export const shipped = (seal: Seal, ship: ShipId) => seal.withShip(ship);
