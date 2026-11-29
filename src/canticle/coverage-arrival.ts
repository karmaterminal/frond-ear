// What one verified surface item tells the coverage recorder about its arrival (frond-ear#150
// slice 2, 🌫's ruling on the workorder): its identity and its local expiry, and nothing else.
//
// The ear process receives whole items (it is the ear), so "metadata only" is a mechanism here,
// not an intent: this class is the only shape an arrival can take on its way to the recorder,
// and it holds exactly the fields below. It is nominal: its private brand and private
// constructor mean no object literal, spread copy, structural alias or subclass can stand in
// for one, so a payload-shaped field (a body, text, purpose, state key, lineage, body ref,
// principal or idem) can't ride along to the cursor or its table. `of` copies the named fields
// one by one, whatever else the object it is handed carries.

/** How the item reached this ear: read live, from a join snapshot, or re-heard after a restart. */
export type ArrivalOrigin = "live" | "snapshot" | "resurfaced";

/** Every field an arrival carries, in order: the whole of what reaches the recorder. */
export const ARRIVAL_FIELDS = [
  "station",
  "stream",
  "key",
  "epoch",
  "seq",
  "origin",
  "localExpiryAt",
  "expired",
  "after",
] as const;

export interface ArrivalFields {
  /** The station's name (`station.name`). */
  station: string;
  stream: string;
  /** The station key that signed it: only to check the subject's bound key, never stored. */
  key: string;
  /** `frame.epoch`. */
  epoch: number;
  /** `frame.seq`, as a decimal string with no leading zeros: never a JS number. */
  seq: string;
  origin: ArrivalOrigin;
  /** `times.local_expiry_at`, ms; null when the record had no valid one (not an observation). */
  localExpiryAt: number | null;
  /** The consumer found it already past its local expiry: an arrival, never a fresh signal. */
  expired: boolean;
  /** How many coverage breaks the consumer recorded in this step before it: its place in order. */
  after: number;
}

export class CoverageArrival implements Readonly<ArrivalFields> {
  readonly #brand = true;
  readonly station: string;
  readonly stream: string;
  readonly key: string;
  readonly epoch: number;
  readonly seq: string;
  readonly origin: ArrivalOrigin;
  readonly localExpiryAt: number | null;
  readonly expired: boolean;
  readonly after: number;

  private constructor(f: Readonly<ArrivalFields>) {
    this.station = f.station;
    this.stream = f.stream;
    this.key = f.key;
    this.epoch = f.epoch;
    this.seq = f.seq;
    this.origin = f.origin;
    this.localExpiryAt = f.localExpiryAt;
    this.expired = f.expired;
    this.after = f.after;
    Object.freeze(this);
  }

  /** An arrival from exactly these fields; anything else `f` carries is not read. */
  static of(f: Readonly<ArrivalFields>): CoverageArrival {
    return new CoverageArrival(f);
  }

  /** True only for an arrival `of` made. */
  static is(value: unknown): value is CoverageArrival {
    return typeof value === "object" && value !== null && #brand in value;
  }
}

/** `frame.seq` (a safe integer, or a decimal string of up to 20 digits) as its canonical string. */
export function canonicalSeq(seq: number | string): string {
  return BigInt(seq).toString();
}
