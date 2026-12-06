import type { SharedHolding } from "#records/lease/holding.ts";

const registry = new Map<string, SharedHolding>();

export const holdingKey = (pid: number, root: string) => `${pid}:${root}`;

export const leaseRegistry = () => registry;
