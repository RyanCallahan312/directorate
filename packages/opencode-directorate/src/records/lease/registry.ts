import type { SharedHolding } from "#records/lease/holding.ts";

const registry = new Map<string, SharedHolding>();

export const holdingUserCount = Symbol("directorate/lease/holding-user-count");

export const holdingKey = (pid: number, root: string) => `${pid}:${root}`;

export const leaseRegistry = () => registry;
