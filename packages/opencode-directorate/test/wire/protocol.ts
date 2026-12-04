export const pairStops = [
  "journal-rename",
  "ledger-rename",
  "seal-rename",
  "journal-remove",
  "none",
] as const;

export type PairStop = (typeof pairStops)[number];

export type WireFormat =
  | "seal"
  | "ledger"
  | "settings"
  | "ship"
  | "attach"
  | "binding"
  | "handover";

export interface WireCase {
  readonly id: string;
  readonly format: WireFormat;
  readonly text: string;
}

export interface WireResult {
  readonly id: string;
  readonly text?: string;
  readonly rejected?: true;
  readonly decodedNegativeZeros: readonly string[];
  readonly negativeZeros: readonly string[];
}

export interface PairChange {
  readonly root: string;
  readonly oldSeal: string;
  readonly oldLedger: string;
  readonly seal: string;
  readonly ledger: string;
  readonly stop: PairStop;
}

interface PairFiles {
  readonly journal: string | null;
  readonly ledger: string | null;
  readonly seal: string | null;
}

export interface Responses {
  readonly archive: { readonly file: string; readonly message: string };
  readonly "lease-read": readonly boolean[];
  readonly "lease-write": readonly string[];
  readonly "pair-read": readonly {
    readonly ledger: string;
    readonly seal: string;
    readonly settled: PairFiles;
  }[];
  readonly "pair-reopen": readonly {
    readonly ledger: string;
    readonly seal: string;
  }[];
  readonly "pair-write": readonly (PairFiles & {
    readonly hit: number;
    readonly rejected: boolean;
    readonly warnings: readonly string[];
  })[];
  readonly wire: {
    readonly sampled: readonly WireCase[];
    readonly written: readonly WireResult[];
  };
}

export type Request =
  | {
      readonly op: "wire";
      readonly cases: readonly WireCase[];
      readonly directory: string;
      readonly sample?: true;
    }
  | { readonly op: "pair-write"; readonly pairs: readonly PairChange[] }
  | { readonly op: "pair-read"; readonly pairs: readonly PairChange[] }
  | { readonly op: "pair-reopen"; readonly pairs: readonly PairChange[] }
  | {
      readonly op: "archive";
      readonly root: string;
      readonly seal: string;
      readonly ledger: string;
    }
  | {
      readonly op: "lease-write";
      readonly root: string;
      readonly tokens: readonly string[];
    }
  | {
      readonly op: "lease-read";
      readonly root: string;
      readonly texts: readonly string[];
    };
