// A record v1 consumer (RFC-0001 §14.18.2–§14.18.4): frond-ear as a *binding* that
// reads a host daemon's records instead of running its own listener
// (`canticle.source: "host-daemon"`; binary-canticle#65, §23.2 question 23 (b)).
//
// Transport-agnostic: feed it lines. It keeps the live set the `hear` tool renders,
// applying the binding's fail-closed rules:
// - an unknown major `v` stops delivery (receive health `failed`, `record_version`);
// - an unknown `type` within v1 is counted and ignored;
// - a missing or mistyped required field drops the record (`malformed_record`);
//   `stream`, `class` and `hop` may be null where the frame doesn't carry them, but
//   a surfaced item must have all three;
// - a `rec_seq` gap marks receive health `degraded`, `records_lost`, and clears the
//   live set, since the gap may have held a `retract` (a reconnect loses records too);
// - nothing from a run is delivered before that run's first `landing_state`;
// - only `frame` records with `admission: verified` and `disposition: surface` are
//   deliverable, and never once past `local_expiry_at`;
// - `retract` removes; an active `mute` withdraws everything;
// - `fatal`, or a run that ends without `bye`, marks receive health `failed` until
//   the next run's `hello` (the restart §14.18.2 expects);
// - a record with a new `run` ends the old one: its live items, presence and datagram
//   clock are dropped, so nothing from it can surface under the new run;
// - `bye` ends the run cleanly: its items stop being deliverable and `hear` says so.
// Over the host socket each connection opens with a two-record bootstrap, the run's
// `hello` and its latest `landing_state` with their original `rec_seq` (§14.18.3
// "Joining a run", binary-canticle#69): see `reconnected()`. Other transports (one
// reader per run, no bootstrap) never call it and take the ordinary rules throughout.
// A connection that asked (`reconnected({ joinSnapshot: true })`) may then carry a join
// snapshot (§14.18.3 "Join snapshot", D36, binary-canticle#81): `snapshot` records in
// their own sequence domain, held until `snapshot_end` and applied all at once
// (complete: replaces the local view; truncated: merge only). Every bootstrap on the
// host socket reports `joined_late` until a complete snapshot or a new run.
// Every map here has a fixed bound (§14.18.2 "nothing in the pipe is unbounded").
// The live set is admitted against the tune (binary-canticle#168 §2.4 step 2, #171 F9):
// each tuned station:stream is a share of its own, and every untuned one is admitted
// under one share together. No ear reads an untuned record, so when the set is full the
// untuned share gives way first; only then does the tuned share holding the most give up a
// record. A flood, tuned or not, fills only its own share, and a quiet tuned stream gets
// in within the bound `#makeRoom` states. What the set drops is counted against the share
// that lost it, degrades receive health while those records would still be on air
// (`live_overflow_tuned` or `live_overflow_untuned`), and reaches `hear` and the next push
// as a local omission (§2.7a).
// Framing: at most 64 KiB per line and nesting depth 8 (§14.18.2 [PROPOSED DEFAULT]).
// Status outlives a reconnect (frond-ear#59): `hello` clears receive health, so `counts`
// (the process's life) counts every health reason each time it is raised, and
// `lastFailure` keeps the latest connection's first failure. `snapshotFrames` counts
// this connection's join snapshot; `counts.snapshot_frames` adds them up.

import { createHash } from "node:crypto";

import {
  type ArrivalFields,
  canonicalSeq,
  CoverageArrival,
} from "./coverage-arrival.ts";
import type { CloseReason, CoverageBreak } from "./coverage.ts";
import type { HeardProvenance, SourceTuple } from "./exposure.ts";
import { EXPIRED_SHOWN_MS, expiryIsNews } from "./ids.ts";
import {
  type GuideItem,
  type GuideSourceView,
  type HearView,
  type LiveItem,
  MAX_WITHDRAWALS,
  type Withdrawal,
} from "./receptor.ts";
import { tunes } from "./tune.ts";
import { MAX_CLAMP_TTL_S } from "./wire.ts";

export const RECORD_V = "canticle-receptor-record/1";
export const MAX_LINE_BYTES = 64 * 1024;
export const MAX_DEPTH = 8;
/** Bounds on what a record stream can grow (§14.18.2). */
export const MAX_LIVE = 4_096;
export const MAX_STATIONS = 256;
/** Tuned streams the live set counts its drops for one by one; past it, they share one count. */
const MAX_OMITTED_STREAMS = 256;
/** The share every untuned station:stream is admitted under. No `station:stream` lacks a colon. */
const UNTUNED = "untuned";
/** Where a tuned stream's drops are counted past `MAX_OMITTED_STREAMS`. */
const OTHER_TUNED = "other";
/** Tuned records the live set dropped that a push could have carried, kept by identity. */
const MAX_DROPS = MAX_LIVE;
/** The join-snapshot entry cap (§14.18.3 "Join snapshot", [PROPOSED DEFAULT]). */
export const MAX_SNAPSHOT_ENTRIES = 511;
/** …and of entry bytes; an entry is measured as its JSON, which is never above its line. */
export const MAX_SNAPSHOT_BYTES = 1024 * 1024;
/** The join-snapshot request line (§14.18.3 "Join snapshot", opt-in). */
export const JOIN_SNAPSHOT_REQUEST = `${JSON.stringify({
  op: "join_snapshot",
  v: RECORD_V,
})}\n`;
const MAX_REASONS = 16;
/** No item outlives the longest class TTL plus clock skew, whatever the record claims. */
const MAX_LOCAL_LIFE_MS = MAX_CLAMP_TTL_S * 1_000 + 60_000;

/**
 * Coverage breaks by counter (frond-ear#150): every counted event is one, named here, or
 * none. A counter not in either list (a future one) breaks every subject as
 * `unclassified_event`, never nothing. The live set's tuned drops break their own
 * station:stream at `#drop`, so their counters are in NO_COVERAGE_BREAK.
 */
const COVERAGE_BREAK_BY_COUNT: Record<string, CloseReason> = {
  malformed_record: "malformed_record",
  line_too_long: "malformed_record",
  depth_exceeded: "malformed_record",
  unknown_type: "malformed_record",
  rec_seq_regression: "malformed_record",
  presence_overflow: "limit_event",
  records_lost: "sequence_gap",
  joined_late: "joined_late",
  run_restarted_without_bye: "run_changed",
  record_version: "receiver_unhealthy",
  malformed_snapshot: "receiver_unhealthy",
  malformed_bootstrap: "receiver_unhealthy",
  exit_without_bye: "receiver_unhealthy",
  fatal: "receiver_unhealthy",
};
const NO_COVERAGE_BREAK = new Set([
  "snapshot_frames",
  "expired_on_arrival",
  "live_overflow",
  "live_overflow_tuned",
  "live_overflow_untuned",
]);
/** Admissions one step carries at most; past it, the step breaks every subject instead. */
const MAX_STEP_ADMISSIONS = MAX_SNAPSHOT_ENTRIES + 1;

/** What one consumer step produced for the coverage recorder (`takeCoverage`). */
export interface ConsumerCoverage {
  breaks: CoverageBreak[];
  admissions: Array<{ station: string; stream: string; key: string }>;
  /**
   * Every verified surface item this step read, projected at the validated boundary before
   * its expiry and live-set decisions (frond-ear#150 slice 2): identity metadata only.
   */
  arrivals: CoverageArrival[];
  progress?: { recSeq: number };
  /** A fresh baseline: a complete join snapshot, or a new run's landing read from its hello. */
  baseline?: true;
}

/** §10.9 admission results; any other value is counted under `other`. */
const ADMISSIONS = new Set([
  "verified",
  "duplicate",
  "capability_exceeded",
  "scope_violation",
  "hop_limit",
  "over_quota",
  "pluck_mismatch",
  "plucked",
  "superseded",
  "class_change",
  "equivocation",
]);
const BREAKER = new Set(["closed", "open", "half_open"]);
/**
 * The `retract` reasons that withdraw a pushed record for delivery's notes (#67): the
 * guide's, and the host's `expired` (kept only for a class whose expiry is news). A
 * supersession's successor speaks for it, and a held item was never surfaced.
 */
const NOTED_REASONS = new Set(["plucked", "revoked", "quarantined", "expired"]);
/**
 * `retract` reasons that withdraw a record (RFC-0002 §2.2): the guide keeps a mark of each
 * while the record would still be on air. A supersession is a newer value, and an expiry
 * is the record's own end; neither is a withdrawal.
 */
const WITHDRAWN_REASONS = new Set(["plucked", "revoked", "quarantined"]);

type WithdrawnMark = NonNullable<HearView["withdrawn"]>[number];

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
type Obj = { [k: string]: Json };

interface LiveRecord {
  idem: string;
  run: string;
  item: LiveItem;
  localExpiryAt: number;
  /**
   * Held from an earlier connection to this run and not yet confirmed by this one's
   * join snapshot: kept (a truncated snapshot may omit it, and only a `retract`
   * removes it then) but not rendered, since a `retract` may have been missed.
   */
  carried?: boolean;
}

/**
 * The live set, by share: every record under the share it was admitted to, and each
 * share's records in admission order, so its oldest is first. Bounded by its admitter.
 */
class LiveSet {
  readonly #all = new Map<string, { record: LiveRecord; share: string }>();
  readonly #shares = new Map<string, Set<string>>();
  /** No record expires before this (it may be early, never late): `expire` skips till then. */
  #soonest = Infinity;

  get size(): number {
    return this.#all.size;
  }

  has(idem: string): boolean {
    return this.#all.has(idem);
  }

  get(idem: string): LiveRecord | undefined {
    return this.#all.get(idem)?.record;
  }

  /** In admission order; a record put again keeps its place. */
  *entries(): IterableIterator<[string, LiveRecord]> {
    for (const [idem, { record }] of this.#all) yield [idem, record];
  }

  *values(): IterableIterator<LiveRecord> {
    for (const { record } of this.#all.values()) yield record;
  }

  set(record: LiveRecord, share: string): void {
    const held = this.#all.get(record.idem);
    if (held !== undefined && held.share !== share) this.#leave(record.idem);
    this.#all.set(record.idem, { record, share });
    this.#soonest = Math.min(this.#soonest, record.localExpiryAt);
    let idems = this.#shares.get(share);
    if (idems === undefined) {
      idems = new Set();
      this.#shares.set(share, idems);
    }
    idems.add(record.idem);
  }

  delete(idem: string): boolean {
    if (!this.#all.has(idem)) return false;
    this.#leave(idem);
    this.#all.delete(idem);
    return true;
  }

  clear(): void {
    this.#all.clear();
    this.#shares.clear();
    this.#soonest = Infinity;
  }

  /**
   * Drops every record past its local expiry, each told to `ranOut`; a full set under a
   * flood calls it often.
   */
  expire(nowMs: number, ranOut: (record: LiveRecord) => void): void {
    if (nowMs < this.#soonest) return;
    let soonest = Infinity;
    for (const [idem, { record }] of this.#all) {
      if (record.localExpiryAt <= nowMs) {
        this.delete(idem);
        ranOut(record);
      } else soonest = Math.min(soonest, record.localExpiryAt);
    }
    this.#soonest = soonest;
  }

  count(share: string): number {
    return this.#shares.get(share)?.size ?? 0;
  }

  oldest(share: string): LiveRecord | undefined {
    const idem = this.#shares.get(share)?.values().next().value;
    return idem === undefined ? undefined : this.#all.get(idem)?.record;
  }

  /** The tuned share holding the most; the untuned one never competes (`#makeRoom`). */
  largestTuned(): { share: string; count: number } | undefined {
    let best: { share: string; count: number } | undefined;
    for (const [share, idems] of this.#shares) {
      if (share === UNTUNED) continue;
      if (best === undefined || idems.size > best.count) {
        best = { share, count: idems.size };
      }
    }
    return best;
  }

  /** How many records each share holds. */
  counts(): Record<string, number> {
    return Object.fromEntries(
      [...this.#shares].map(([share, idems]) => [share, idems.size]),
    );
  }

  /** The tune changed: every record goes to the share it would be admitted to now. */
  reshare(shareOf: (record: LiveRecord) => string): void {
    const all = [...this.#all.values()];
    this.#shares.clear();
    for (const held of all) {
      held.share = shareOf(held.record);
      this.set(held.record, held.share);
    }
  }

  #leave(idem: string): void {
    const share = this.#all.get(idem)!.share;
    const idems = this.#shares.get(share)!;
    idems.delete(idem);
    if (idems.size === 0) this.#shares.delete(share);
  }
}

/** One record the live set dropped: its identity, and `n`, its place in `pushableTotal`. */
export interface LiveDrop {
  n: number;
  /** When the live set dropped it (this host's clock). */
  at: number;
  /** Its local expiry: it would be on air until then. */
  until: number;
  key: string;
  epoch: number;
  stream: string;
  seq: string;
  /** Its verified class: whether it could have woken a session (binary-canticle#176). */
  class: string;
}

/**
 * What the live set dropped from one share (§2.7a local omission, `live_overflow`): the
 * records of its current window, which would still be on air until `until`, dropped
 * between `from` and `to` (this host's clock); and `total`, every one since this entry
 * began (`serial`), which delivery compares with what it has already reported. The
 * `pushable` counts are those sung at hop 0 and not wake-derived: the only ones a push
 * could have carried. A dropped record may be one delivery already pushed, dropped, told
 * of or still waits on (the set held it, then gave it up; or a copy of it came back and was
 * refused), so `hearView` names the latest pushable drops in `drops`, and delivery counts
 * only those it never accounted for.
 */
export interface LiveOmission {
  station: string;
  stream: string;
  /** The station key of the latest record dropped (delivery's allowlist names keys). */
  key: string;
  count: number;
  from: number;
  to: number;
  until: number;
  total: number;
  pushable: number;
  pushableTotal: number;
  /**
   * In a `hearView`: the latest of `pushableTotal` still kept, oldest first (`MAX_LIVE`
   * across every entry, in fair shares); one past the bound is known only by its count.
   */
  drops?: LiveDrop[];
  /** Tells this entry from an earlier one for the same share that was let go. */
  serial: number;
}

/** A join-snapshot entry, parsed and held until `snapshot_end`. */
/** An arrival as the consumer projects it, before its place in a step is known. */
type Projection = Omit<ArrivalFields, "after">;

type SnapshotEntry =
  | { kind: "frame"; live: LiveRecord; arrival?: Projection }
  | { kind: "presence"; name: string; state: string }
  | { kind: "skip"; arrival?: Projection };

/**
 * Where this connection is with its join snapshot. `not_asked`: no request sent (or a
 * transport without a bootstrap). `unsupported`: asked, but `hello` doesn't offer it.
 * `pending`: asked and offered, nothing yet. `open`: entries arriving. `complete` /
 * `truncated`: `snapshot_end` applied.
 */
export type JoinSnapshotState =
  | "not_asked"
  | "unsupported"
  | "pending"
  | "open"
  | "complete"
  | "truncated";

export type ReceiveHealth =
  | "starting"
  | "ok"
  | "degraded"
  | "failed"
  | "stopped";

/** Nesting depth of a JSON text, counted outside strings; stops early past `limit`. */
export function jsonDepth(text: string, limit = MAX_DEPTH + 1): number {
  let depth = 0;
  let max = 0;
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (c === "\\") i++;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === "{" || c === "[") {
      depth++;
      if (depth > max) {
        max = depth;
        if (max > limit) return max;
      }
    } else if (c === "}" || c === "]") depth--;
  }
  return max;
}

const isObj = (v: unknown): v is Obj =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const int = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v);
const str = (v: unknown): v is string => typeof v === "string";
const intOrNull = (v: unknown) => v === null || int(v);
const strOrNull = (v: unknown) => v === null || str(v);
/** A sender-chosen reason, bounded to a short token before it is kept. */
const reasonToken = (v: unknown) =>
  str(v) && /^[a-z0-9_]{1,40}$/u.test(v) ? v : "other";

/** §14.11 lineage root from a record, as `key:epoch:stream:seq`; undefined if absent. */
function rootOf(lineage: Json | undefined): string | undefined {
  if (!isObj(lineage)) return undefined;
  const r = lineage.root;
  if (str(r)) return r;
  if (
    isObj(r) &&
    str(r.key_id) &&
    int(r.epoch) &&
    (int(r.stream_id) || str(r.stream_id)) &&
    (int(r.seq) || str(r.seq))
  ) {
    const stream = int(r.stream_id)
      ? r.stream_id.toString(16).padStart(8, "0")
      : r.stream_id;
    return `${r.key_id.slice(0, 16)}:${r.epoch}:${stream}:${r.seq}`;
  }
  return undefined;
}

/** A record v1 stream id as a number: an integer, or 8 hex digits; null for a name. */
function streamNumber(v: Json | undefined): number | null {
  if (int(v)) return v;
  return str(v) && /^[0-9a-f]{8}$/iu.test(v) ? Number.parseInt(v, 16) : null;
}

/** A lineage root as #162's tuple: an object, or `key:epoch:stream:seq`; null otherwise. */
function rootTuple(lineage: Json | undefined): SourceTuple | null {
  if (!isObj(lineage)) return null;
  const r = lineage.root;
  if (
    isObj(r) &&
    str(r.key_id) &&
    int(r.epoch) &&
    (int(r.seq) || (str(r.seq) && /^\d{1,20}$/u.test(r.seq)))
  ) {
    return {
      key_id: r.key_id,
      epoch: r.epoch,
      stream_id: streamNumber(r.stream_id),
      seq: r.seq,
    };
  }
  const parts = str(r) ? r.split(":") : [];
  if (
    parts.length === 4 &&
    /^\d+$/u.test(parts[1]!) &&
    /^\d{1,20}$/u.test(parts[3]!)
  ) {
    return {
      key_id: parts[0]!,
      epoch: Number(parts[1]),
      stream_id: streamNumber(parts[2]),
      seq: parts[3]!,
    };
  }
  return null;
}

/**
 * A deliverable frame record as the exposure ledger keeps it (#117, binary-canticle#162's
 * `PayloadSource`): its own fields, as the host daemon sent them, never the rendered text.
 * Read when a push is fenced, so a join snapshot's entries say so by then.
 */
function frameProvenance(
  rec: Obj,
  run: string,
  item: LiveItem,
  heardAt: number,
  offset: number,
): HeardProvenance {
  const f = rec.frame as Obj;
  const times = rec.times as Obj;
  const body = isObj(rec.body) ? rec.body : undefined;
  const ref = isObj(rec.body_ref) ? rec.body_ref : undefined;
  const text = body && str(body.text) ? body.text : undefined;
  const sha = (v: string) =>
    createHash("sha256").update(v, "utf8").digest("hex");
  // The body's digest as the record gives it; for a text body its text is the body, so its
  // digest is that text's. A body with neither is one frond-ear can't vouch for.
  const bodySha =
    body && str(body.sha256)
      ? body.sha256.toLowerCase()
      : text !== undefined
        ? sha(text)
        : undefined;
  return {
    item: {
      key_id: f.key_id as string,
      epoch: f.epoch as number,
      stream_id: streamNumber(f.stream_id),
      seq: f.seq as number | string,
    },
    idem: rec.idem as string,
    root: rootTuple(rec.lineage),
    hop: rec.hop as number,
    class: rec.class as string,
    scope: rec.scope as string,
    lens: int(rec.lens) ? rec.lens : null,
    station: item.station,
    principal: item.principal ?? null,
    stream: item.stream,
    stateKey: item.stateKey ?? null,
    flags: {
      refresh: item.refresh === true,
      wake_derived: item.wakeDerived ?? null,
      exercise: item.exercise === true,
    },
    times: {
      issued_at: times.issued_at as number,
      expires_at: times.expires_at as number,
      received_at: int(times.received_at) ? times.received_at : null,
      heard_at: heardAt,
      offset_ms: offset,
      local_expiry_at: times.local_expiry_at as number,
    },
    sourceBody:
      body && bodySha !== undefined
        ? {
            // As record v1 gives it, or null: never a made-up 1 (#162 takes no body
            // without one, so `conformant` won't either).
            ctype: str(body.ctype) || int(body.ctype) ? body.ctype : null,
            size: int(body.size)
              ? body.size
              : Buffer.byteLength(text ?? "", "utf8"),
            sha256: bodySha,
            textSha256: text === undefined ? null : sha(text),
          }
        : null,
    bodyRef:
      ref && str(ref.url) && str(ref.sha256) && int(ref.size)
        ? { url: ref.url, sha256: ref.sha256, size: ref.size }
        : null,
    receiver: {
      run,
      source: item.origin === "snapshot" ? "snapshot" : "live",
      journalSequence: null,
      recordSequence: int(rec.rec_seq) ? rec.rec_seq : null,
    },
  };
}

/** The failure `lastFailure` keeps: its reason, when, and the run the binding held. */
export interface FailureRecord {
  reason: string;
  at: number;
  run: string | null;
}

export class RecordConsumer {
  health: ReceiveHealth = "starting";
  healthReasons: string[] = [];
  /**
   * Counters for the binding's own status over the process's life: malformed records,
   * unknown types, and each health reason every time it is raised (frond-ear#59).
   */
  readonly counts: Record<string, number> = {};
  /**
   * The first failure of the latest connection that failed (frond-ear#59). A later
   * failure on that connection, such as the close after a `fatal`, is its consequence
   * and doesn't replace it. `hello` clears receive health, never this.
   */
  lastFailure: FailureRecord | null = null;
  /** This connection (or run) has failed already. */
  #failedHere = false;
  /** A line arrived since the last close: a close that follows none reports nothing. */
  #receiving = false;
  /**
   * An unknown major `v` stopped delivery for the process's life. Its own flag, not a
   * health reason: a `fatal`'s reason may read `record_version` too, and reasons are capped.
   */
  #versionStopped = false;
  run: string | undefined;
  #lastSeq: number | undefined;
  /**
   * Where this connection is in §14.18.3 "Joining a run". `stream`: no per-connection
   * bootstrap (a transport that never calls `reconnected()`). `hello` / `landing`: the
   * two bootstrap records are due. `join`: the next record is the first live one.
   * `live`: ordinary rules. `lost`: a malformed bootstrap; nothing more is read from
   * this connection, and the transport closes it (`connectionLost`).
   */
  #conn: "stream" | "hello" | "landing" | "join" | "live" | "lost" = "stream";
  #helloSeq = 0;
  /** This connection rejoins a run the binding already held records from. */
  #rejoin = false;
  #landingSeen = false;
  #byeSeen = false;
  /** This connection asked for a join snapshot (its first line). */
  #snapAsked = false;
  snapshotState: JoinSnapshotState = "not_asked";
  /** The snapshot's watermark *W*, once its first record (or `snapshot_end`) arrives. */
  #snapW: number | undefined;
  /** Entries held until `snapshot_end`; never more than the cap. */
  #snapHeld: SnapshotEntry[] = [];
  #snapBytes = 0;
  /** A truncated snapshot's `omitted`, for status and `hear`. */
  snapshotOmitted: number | undefined;
  /** How many frames this connection's join snapshot brought, once applied (frond-ear#59). */
  snapshotFrames: number | undefined;
  mute: { until: number | null; by: string | null } | null = null;
  /** The receptor's circuit breaker, from its latest `landing_state` (§14.8.3). */
  breaker: "closed" | "open" | "half_open" | undefined;
  lastDatagramAt: number | undefined;
  noDatagrams = false;
  readonly presence = new Map<string, string>();
  /** The coverage step being collected (frond-ear#150), when tracking. */
  #cov: ConsumerCoverage | undefined;
  /** This run's records have been read in order from its `hello` on this transport. */
  #runFromHello = false;
  readonly #live = new LiveSet();
  /**
   * Idem → a withdrawal for delivery's notes (#67): a `retract`, or a record that ran out
   * on view, until `until`. Not the guide's marks (`#withdrawn`, #133).
   */
  readonly #withdrawals = new Map<string, Withdrawal>();
  /**
   * What the host daemon withdrew from the live set, by idem, each until the record would
   * have left anyway; at most `MAX_LIVE`, the oldest going first. Facts, not live state:
   * a lost connection or a new run leaves them be.
   */
  readonly #withdrawn = new Map<string, WithdrawnMark>();
  /** Every ear's `station:stream` patterns together: what admission counts as tuned. */
  #tune: readonly string[];
  /** Per share, what the live set dropped (tuned streams, at most `MAX_OMITTED_STREAMS`). */
  readonly #omitted = new Map<string, LiveOmission>();
  #omittedSerial = 0;
  /**
   * Tune patterns that take in a stream whose drops went to the shared count, since its
   * window opened: the ears `hearView` shows that count to.
   */
  readonly #otherPatterns = new Set<string>();
  /** The latest pushable tuned drops, per entry, each oldest first (`#keepDrop`). */
  readonly #drops = new Map<string, Map<number, LiveDrop>>();
  #dropCount = 0;
  /**
   * Patterns tuned (by `retune`) while the untuned share was dropping records that would
   * still be on air: until `until`, such a stream's records from before `at` may be missing.
   */
  readonly #retuned = new Map<
    string,
    { at: number; dropped: number; until: number }
  >();

  /** `tune`: every ear's `station:stream` patterns; none tunes nothing, so all share one. */
  constructor(options: { tune?: readonly string[] } = {}) {
    this.#tune = [...new Set(options.tune ?? [])];
  }

  #count(name: string, n = 1): void {
    this.counts[name] = (this.counts[name] ?? 0) + n;
    if (
      NO_COVERAGE_BREAK.has(name) ||
      name.startsWith("not_deliverable_") ||
      /^(snapshot|bootstrap)_/u.test(name)
    )
      return; // well-formed but not deliverable; or counted with malformed_record too
    // A break between a run's hello and its landing voids that baseline (🌫 F1 on #152):
    // the landing can't certify what the broken record may have meant.
    this.#runFromHello = false;
    if (this.#cov === undefined) return;
    this.#covBreak(COVERAGE_BREAK_BY_COUNT[name] ?? "unclassified_event");
  }

  /** Collect coverage steps from now on (frond-ear#150); `takeCoverage` reads them. */
  trackCoverage(): void {
    this.#cov ??= { breaks: [], admissions: [], arrivals: [] };
  }

  /** What the step since the last take produced; undefined unless tracking. */
  takeCoverage(): ConsumerCoverage | undefined {
    const taken = this.#cov;
    if (taken === undefined) return undefined;
    this.#cov = { breaks: [], admissions: [], arrivals: [] };
    return taken;
  }

  #covBreak(reason: CloseReason, station?: string, stream?: string): void {
    const cov = this.#cov;
    if (cov === undefined) return;
    if (cov.breaks.length >= 64) {
      // Past this, one break for everything says the same and stays bounded.
      if (
        !cov.breaks.some(
          (b) => b.station === undefined && b.reason === "limit_event",
        )
      )
        cov.breaks.push({ reason: "limit_event" });
      return;
    }
    cov.breaks.push(
      station !== undefined && stream !== undefined
        ? { reason, station, stream }
        : { reason },
    );
  }

  /** A fresh baseline now: what this step broke before it, it covers. */
  #covBaseline(): void {
    const cov = this.#cov;
    if (cov === undefined) return;
    cov.baseline = true;
    for (const b of cov.breaks) b.prior = true;
  }

  /**
   * A verified surface item read (frond-ear#150 slice 2): its arrival, in its place among this
   * step's breaks. Past the per-step cap, the step breaks every subject instead.
   */
  #covArrive(p: Projection): void {
    const cov = this.#cov;
    if (cov === undefined) return;
    if (cov.arrivals.length >= MAX_STEP_ADMISSIONS) {
      this.#covBreak("limit_event");
      return;
    }
    cov.arrivals.push(CoverageArrival.of({ ...p, after: cov.breaks.length }));
  }

  #covAdmit(item: LiveItem): void {
    const cov = this.#cov;
    if (cov === undefined) return;
    if (cov.admissions.length >= MAX_STEP_ADMISSIONS) {
      this.#covBreak("limit_event");
      return;
    }
    cov.admissions.push({
      station: item.station,
      stream: item.stream,
      key: item.key,
    });
  }

  /**
   * Bootstrap read, and this run's landing_state seen, on this connection: what coverage
   * calls landed. A transport without a bootstrap never is.
   */
  get landed(): boolean {
    return this.#conn === "live" && this.#landingSeen;
  }

  /**
   * The link words `hearView` and `guideView` carry, for a transport that says whether it
   * is `listening`: the one derivation both those views and coverage read.
   */
  link(listening: boolean): {
    listening: boolean;
    ended: boolean;
    blind: boolean;
  } {
    const live = this.health !== "failed" && this.health !== "stopped";
    return {
      listening: listening && live,
      ended: this.health === "stopped",
      blind:
        !listening || this.noDatagrams || this.lastDatagramAt === undefined,
    };
  }

  /** Let a lapsed live_overflow reason go now, as a status read would. */
  syncHealth(nowMs: number): void {
    this.#syncOverflow(nowMs);
  }

  /** One line from the transport. Never throws. */
  feedLine(line: string, nowMs: number): void {
    if (Buffer.byteLength(line) > MAX_LINE_BYTES) {
      this.dropLine("line_too_long", nowMs);
      return;
    }
    if (line.trim() === "") return;
    if (jsonDepth(line) > MAX_DEPTH) {
      this.dropLine("depth_exceeded", nowMs);
      return;
    }
    let rec: unknown;
    try {
      rec = JSON.parse(line);
    } catch {
      this.dropLine("malformed_record", nowMs);
      return;
    }
    this.feed(rec, nowMs);
  }

  /** A line the transport couldn't read as a record. In a bootstrap it loses the connection. */
  dropLine(reason: string, nowMs: number): void {
    if (this.#versionStopped) return; // ignored, like every record
    this.#receiving = true;
    this.#count(reason);
    if (this.#conn === "hello" || this.#conn === "landing")
      this.#badBootstrap(nowMs);
    // A line lost mid-snapshot is an entry lost: the snapshot can't be applied.
    else if (this.snapshotState === "open") this.#badSnapshot(nowMs);
  }

  /** The bootstrap or the join snapshot was malformed: the transport must drop this connection. */
  get connectionLost(): boolean {
    return this.#conn === "lost";
  }

  feed(rec: unknown, nowMs: number): void {
    if (this.#versionStopped) return; // delivery stopped for good on an unknown major version
    this.#receiving = true;
    if (this.#conn === "lost") return;
    if (
      !isObj(rec) ||
      !str(rec.v) ||
      !str(rec.type) ||
      !int(rec.rec_seq) ||
      !str(rec.run)
    ) {
      this.dropLine("malformed_record", nowMs);
      return;
    }
    if (rec.v !== RECORD_V) {
      if (rec.v.startsWith("canticle-receptor-record/")) {
        this.#versionStopped = true;
        this.#fail("record_version", nowMs);
        this.#dropLive();
      } else this.dropLine("malformed_record", nowMs);
      return;
    }
    if (this.#conn === "hello" || this.#conn === "landing") {
      this.#bootstrap(
        rec as Obj & { type: string; rec_seq: number; run: string },
        nowMs,
      );
      return;
    }
    if (rec.type === "snapshot" || rec.type === "snapshot_end") {
      this.#snapshotRecord(
        rec as Obj & { type: string; rec_seq: number; run: string },
        nowMs,
      );
      return;
    }
    if (this.snapshotState === "open") {
      // Live records above W queue behind the snapshot (§14.18.3 "The cut"): one
      // between its entries means the snapshot is not what the daemon cut.
      this.#badSnapshot(nowMs, "snapshot_interrupted");
      return;
    }
    if (this.#conn === "join") {
      this.#conn = "live";
      if (rec.run === this.run) {
        // §14.18.3 step 2: the first live record is above the baseline, and the
        // skip to it is never itself a gap. Loss depends only on the join kind: a
        // first join loses nothing; a rejoin is `records_lost` exactly once, even
        // when the first live record directly follows the baseline (records emitted
        // while away, a retract among them, are not replayed).
        if (rec.rec_seq <= this.#lastSeq!) {
          this.#count("rec_seq_regression");
          this.#conn = "join";
          return;
        }
        // The rejoin's loss keeps what was carried: a join snapshot may still
        // confirm it, and without one it was dropped at `hello` already.
        if (this.#rejoin) this.#lose(false);
        this.#lastSeq = rec.rec_seq - 1; // the join itself is not a gap
      }
    }
    if (rec.run !== this.run) this.#beginRun(rec.run);
    if (this.#lastSeq !== undefined && rec.rec_seq !== this.#lastSeq + 1) {
      if (rec.rec_seq <= this.#lastSeq) {
        this.#count("rec_seq_regression");
        return;
      }
      this.#lose();
    }
    this.#lastSeq = rec.rec_seq;
    // Read in rec_seq order: the step this record rides on certifies it was processed.
    if (this.#cov !== undefined) this.#cov.progress = { recSeq: rec.rec_seq };
    switch (rec.type) {
      case "hello":
        // A new run's readiness receipt: a failed or degraded receive recovers
        // (the restart §14.18.2 expects), except an unknown major version.
        this.health = "ok";
        this.healthReasons = [];
        // Read from its very first record: its landing_state will be a fresh baseline.
        this.#runFromHello = true;
        return;
      case "landing_state":
        if (!this.#landing(rec)) this.#count("malformed_record");
        else if (this.#runFromHello) this.#covBaseline();
        this.#runFromHello = false;
        return;
      case "frame":
        this.#frame(rec, nowMs);
        return;
      case "retract":
        if (!str(rec.idem)) {
          this.#count("malformed_record");
          return;
        }
        if (str(rec.reason) && WITHDRAWN_REASONS.has(rec.reason)) {
          this.#markWithdrawn(rec.idem, rec.reason, nowMs);
        }
        this.#retracted(rec.idem, rec.reason, nowMs);
        this.#live.delete(rec.idem);
        return;
      case "presence":
        {
          const name = isObj(rec.station) ? rec.station.name : rec.station;
          if (!str(name) || !str(rec.state)) {
            this.#count("malformed_record");
          } else this.#setPresence(name, rec.state);
        }
        return;
      case "health":
        if (int(rec.last_datagram_at))
          this.lastDatagramAt = rec.last_datagram_at;
        this.noDatagrams =
          Array.isArray(rec.reasons) && rec.reasons.includes("no_datagrams");
        return;
      case "fatal":
        // The reason is the sender's: it counts as `fatal`, never as a key of its own.
        this.#fail(reasonToken(rec.reason), nowMs, "fatal");
        return;
      case "bye":
        // A clean end: the run's items stop being deliverable now, not at local
        // expiry, since no retract for them can follow from this run.
        this.#byeSeen = true;
        this.health = "stopped";
        this.#dropLive();
        this.#landingSeen = false;
        return;
      default:
        this.#count("unknown_type");
    }
  }

  /**
   * §14.18.3 step 1, bootstrap validation: `hello`, then a `landing_state` of the
   * same run with a higher `rec_seq`. Neither is checked against the gap or
   * regression rules; the landing state replaces the run's, and its `rec_seq` is
   * this connection's baseline. Anything else is `malformed_record`: the connection
   * is lost.
   */
  #bootstrap(
    rec: Obj & { type: string; rec_seq: number; run: string },
    nowMs: number,
  ): void {
    if (this.#conn === "hello") {
      if (rec.type !== "hello")
        return this.#badBootstrap(nowMs, "bootstrap_not_hello");
      // A rejoin only if the binding already held records from this run.
      this.#rejoin = rec.run === this.run;
      if (!this.#rejoin) this.#beginRun(rec.run);
      if (this.#snapAsked)
        this.snapshotState =
          rec.join_snapshot === true ? "pending" : "unsupported";
      // What an earlier connection carried survives only for a snapshot to confirm
      // (or, if truncated, to leave alone); with none coming, a missed `retract`
      // could keep it forever, so it goes now, as before D36.
      if (this.snapshotState !== "pending") this.#dropLive();
      this.#helloSeq = rec.rec_seq;
      this.health = "ok";
      this.healthReasons = [];
      // §14.18.3 "Join snapshot": every bootstrap joins a run in progress, however
      // early it looks (the baseline is the *latest* landing_state, not the first).
      // Only a complete snapshot on this connection, or a new run, clears it.
      this.#degrade("joined_late");
      this.#conn = "landing";
      return;
    }
    if (rec.type !== "landing_state")
      return this.#badBootstrap(nowMs, "bootstrap_not_landing_state");
    if (rec.run !== this.run)
      return this.#badBootstrap(nowMs, "bootstrap_run_mismatch");
    if (rec.rec_seq <= this.#helloSeq)
      return this.#badBootstrap(nowMs, "bootstrap_seq_order");
    if (!this.#landing(rec))
      return this.#badBootstrap(nowMs, "bootstrap_landing_state_fields");
    this.#lastSeq = rec.rec_seq;
    this.#conn = "join";
  }

  /**
   * §14.18.3 "Join snapshot", validation and application. `snapshot` records come
   * only after the bootstrap, on a connection that asked, before one `snapshot_end`;
   * `snap_seq` runs 1, 2, 3 … without a skip; every one carries the same `rec_seq`
   * *W* ≥ the baseline and the last live `rec_seq` read; `snapshot_end` repeats *W*
   * and counts them. Anything else is `malformed_record` and loses the connection.
   * None of them is checked against the gap or regression rules.
   */
  #snapshotRecord(
    rec: Obj & { type: string; rec_seq: number; run: string },
    nowMs: number,
  ): void {
    if (this.#conn === "stream") {
      // No connection, so nobody asked: count it, and nothing more.
      this.#count("malformed_record");
      this.#count("snapshot_unsolicited");
      return;
    }
    if (!this.#snapAsked)
      return this.#badSnapshot(nowMs, "snapshot_unsolicited");
    if (this.#conn !== "join" && this.#conn !== "live")
      return this.#badSnapshot(nowMs, "snapshot_before_bootstrap");
    if (this.snapshotState === "complete" || this.snapshotState === "truncated")
      return this.#badSnapshot(nowMs, "snapshot_after_end");
    if (rec.run !== this.run)
      return this.#badSnapshot(nowMs, "snapshot_run_mismatch");
    if (this.#snapW === undefined) {
      if (rec.rec_seq < this.#lastSeq!)
        return this.#badSnapshot(nowMs, "snapshot_watermark_behind");
      this.#snapW = rec.rec_seq;
    } else if (rec.rec_seq !== this.#snapW) {
      return this.#badSnapshot(nowMs, "snapshot_watermark_changed");
    }
    if (this.#conn === "join") {
      // §14.18.3 step 2 for a snapshot that comes first: the step from the baseline
      // is a join, never a gap; a rejoin still reports its loss once.
      this.#conn = "live";
      if (this.#rejoin) this.#lose(false);
    }
    if (rec.type === "snapshot") {
      this.snapshotState = "open";
      if (rec.snap_seq !== this.#snapHeld.length + 1)
        return this.#badSnapshot(nowMs, "snapshot_seq");
      this.#snapBytes += Buffer.byteLength(JSON.stringify(rec.entry ?? null));
      if (
        this.#snapHeld.length >= MAX_SNAPSHOT_ENTRIES ||
        this.#snapBytes > MAX_SNAPSHOT_BYTES
      )
        return this.#badSnapshot(nowMs, "snapshot_over_cap");
      const entry = this.#snapshotEntry(rec, nowMs);
      if (entry === undefined)
        return this.#badSnapshot(nowMs, "snapshot_entry");
      this.#snapHeld.push(entry);
      return;
    }
    // snapshot_end
    if (
      rec.watermark !== this.#snapW ||
      rec.count !== this.#snapHeld.length ||
      typeof rec.truncated !== "boolean" ||
      (rec.truncated && !(int(rec.omitted) && rec.omitted >= 0))
    )
      return this.#badSnapshot(nowMs, "snapshot_end_mismatch");
    this.#applySnapshot(rec.truncated, nowMs);
    this.snapshotOmitted = rec.truncated ? (rec.omitted as number) : undefined;
    this.#lastSeq = this.#snapW; // ordinary rules from W + 1
    if (!rec.truncated) this.#clearReason("joined_late");
    if (this.#cov !== undefined) {
      this.#cov.progress = { recSeq: this.#snapW! };
      if (!rec.truncated) this.#covBaseline();
    }
  }

  /**
   * One `snapshot` record's `entry`: the fields of the item's latest deliverable
   * `frame` record (without `v`, `type`, `rec_seq` and `run`), or a station's current
   * presence as a `presence` record carries it. Accepted flat in `entry` (told apart by
   * `idem` / `state`) or wrapped one level as `{frame: …}` / `{presence: …}`.
   * Undefined when malformed; `skip` when well-formed but not deliverable now.
   */
  #snapshotEntry(rec: Obj, nowMs: number): SnapshotEntry | undefined {
    const e = rec.entry;
    if (!isObj(e)) return undefined;
    let fields: Obj | undefined;
    let kind: "frame" | "presence" | undefined;
    if (isObj(e.presence)) [kind, fields] = ["presence", e.presence];
    else if (isObj(e.frame) && str(e.frame.idem))
      [kind, fields] = ["frame", e.frame];
    else if (str(e.idem)) [kind, fields] = ["frame", e];
    else if (str(e.state)) [kind, fields] = ["presence", e];
    if (kind === undefined || fields === undefined) return undefined;
    if (kind === "presence") {
      const name = isObj(fields.station) ? fields.station.name : fields.station;
      if (!str(name) || !str(fields.state)) return undefined;
      return { kind: "presence", name, state: fields.state };
    }
    // The same deliverability check as a live `frame` record (§14.18.4). Its arrival is held
    // with it, and counts only if the snapshot is applied.
    const held: { arrival?: Projection } = {};
    const parsed = this.#parseFrame(
      fields,
      nowMs,
      "snapshot",
      this.#cov === undefined
        ? undefined
        : (p) => {
            held.arrival = p;
          },
    );
    if (parsed === "malformed") return undefined;
    if (parsed === undefined) return { kind: "skip", ...held };
    parsed.item.origin = "snapshot";
    return { kind: "frame", live: parsed, ...held };
  }

  /**
   * `snapshot_end` arrived: apply the held entries at once. Complete: the run's
   * presence table and surfaced set become the snapshot's, so an item absent from it
   * leaves the local view (that is all absence does: no `retract`, nothing settled).
   * Truncated: merge only; absence means nothing, and what was carried stays, until a
   * `retract`. Snapshot frames count toward nothing (§14.6 rate, budget, salience), like
   * `dedup: resurfaced`: this binding keeps no such quantity, so holding them in the live
   * set is all this does. Whether one reaches a session is the delivery modes' call
   * (delivery.ts): they push a record at most once, by identity, so a snapshot frame
   * already pushed is never pushed again, and one never pushed goes out once (a
   * departure from D36's "no wake", for frond-ear#65's exactly-once after a dropped link).
   */
  #applySnapshot(truncated: boolean, nowMs: number): void {
    const held = this.#snapHeld;
    this.#snapHeld = [];
    this.#snapBytes = 0;
    this.snapshotState = truncated ? "truncated" : "complete";
    if (!truncated) {
      this.#live.clear();
      this.presence.clear();
    }
    let frames = 0;
    for (const entry of held) {
      if (entry.kind !== "presence" && entry.arrival !== undefined)
        this.#covArrive(entry.arrival);
      if (entry.kind === "frame") {
        frames++;
        this.#hold(entry.live, nowMs);
      } else if (entry.kind === "presence")
        this.#setPresence(entry.name, entry.state);
    }
    this.snapshotFrames = frames;
    if (frames > 0) this.#count("snapshot_frames", frames);
    // Truncated: what the snapshot left out stays held, and is shown again.
    for (const r of this.#live.values()) delete r.carried;
  }

  /** The snapshot can't be trusted: discard it and lose the connection. */
  #badSnapshot(nowMs: number, reason?: string): void {
    if (reason !== undefined) {
      this.#count("malformed_record");
      this.#count(reason);
    }
    this.#snapHeld = [];
    this.#snapBytes = 0;
    this.#conn = "lost";
    this.#landingSeen = false;
    this.#fail("malformed_snapshot", nowMs);
  }

  /** `reason`: what the bootstrap record got wrong (unset: the line was already counted). */
  #badBootstrap(nowMs: number, reason?: string): void {
    if (reason !== undefined) {
      this.#count("malformed_record");
      this.#count(reason);
    }
    this.#conn = "lost";
    this.#dropLive();
    this.#landingSeen = false;
    this.#fail("malformed_bootstrap", nowMs);
  }

  /** A `landing_state`'s fields; false (nothing applied) when malformed. */
  #landing(rec: Obj): boolean {
    // A mistyped mute must not read as "not muted": drop it, keep the last one.
    const mute = rec.mute;
    const muteOk =
      mute === null ||
      (isObj(mute) && intOrNull(mute.until) && strOrNull(mute.by));
    if (
      !("mute" in rec) ||
      !muteOk ||
      !str(rec.breaker) ||
      !BREAKER.has(rec.breaker)
    )
      return false;
    this.#landingSeen = true;
    this.mute = isObj(mute)
      ? { until: mute.until as number | null, by: mute.by as string | null }
      : null;
    this.breaker = rec.breaker as "closed" | "open" | "half_open";
    return true;
  }

  /** A new receptor run: the previous one ended without `bye` unless we saw it. */
  #beginRun(run: string): void {
    if (this.run !== undefined && !this.#byeSeen)
      this.#degrade("run_restarted_without_bye");
    this.#endRun();
    this.run = run;
    this.#lastSeq = undefined;
    // A hello read for another run vouches for nothing in this one (🌫's ruling on #152):
    // only this run's own hello, read in order, makes its landing_state a fresh baseline.
    this.#runFromHello = false;
    this.#byeSeen = false;
    this.#failedHere = false;
  }

  /**
   * Records were lost: the gap may have held a retract, so nothing heard before it
   * stays. A rejoin's loss (`clear` false) leaves what was carried to the join
   * snapshot, which already hides it until it is confirmed.
   */
  #lose(clear = true): void {
    this.#runFromHello = false;
    this.#degrade("records_lost");
    if (clear) this.#dropLive();
  }

  #setPresence(name: string, state: string): void {
    if (!this.presence.has(name) && this.presence.size >= MAX_STATIONS)
      this.#count("presence_overflow");
    else this.presence.set(name, state);
  }

  #frame(rec: Obj, nowMs: number): void {
    const parsed = this.#parseFrame(
      rec,
      nowMs,
      "live",
      this.#cov === undefined ? undefined : (p) => this.#covArrive(p),
    );
    if (parsed === "malformed") this.#count("malformed_record");
    else if (parsed !== undefined) this.#hold(parsed, nowMs);
  }

  /**
   * Put a deliverable record in the live set, within its bound, under the share the tune
   * gives it now (§2.4 step 2: tuned or not is decided here, not when an ear reads).
   */
  #hold(r: LiveRecord, nowMs: number): void {
    const share = this.#shareOf(r.item);
    if (!this.#live.has(r.idem) && this.#live.size >= MAX_LIVE) {
      this.#prune(nowMs);
      if (this.#live.size >= MAX_LIVE && !this.#makeRoom(share, r, nowMs))
        return;
    }
    this.#live.set(r, share);
    this.#covAdmit(r.item);
    // The host vouches for it again (a revoke undone, a restart that resurfaced it): a
    // withdrawal mark from before must not hide a record that is live (🌿 N2 on #133).
    this.#withdrawn.delete(r.idem);
  }

  /** A tuned record's share is its own `station:stream`; every untuned one shares one. */
  #shareOf(item: LiveItem): string {
    return tunes(this.#tune, item.station, item.stream)
      ? `${item.station}:${item.stream}`
      : UNTUNED;
  }

  /**
   * The set is full, and nothing in it has expired. No ear reads an untuned record
   * (`hearView` reads through the tune), so the untuned share gives way first: an untuned
   * newcomer is refused, and a tuned one takes the place of the oldest untuned record while
   * there is one. Only with none left does the tuned share holding the most give up a
   * record: if that is the newcomer's own, or holds within one of it, the newcomer is
   * refused; otherwise that share's oldest record goes. Either way the share that lost a
   * record counts it.
   *
   * So a flood fills only its own share, and with nothing untuned left, a tuned record gets
   * in only if some tuned share holds at least two more than its own. Each tuned stream can
   * therefore keep at least ⌈4096/S⌉ − 1 records whatever the others send, S being the
   * tuned streams holding records, itself included: a stream's first record finds room
   * unless 4096 tuned streams hold one record each (a `*:` tune over that many stations).
   *
   * A share's own records go oldest first, and a full share refuses its newest. Record v1
   * declares no stream's shape (#168 §2.1's latest-state or ordered events; the stream
   * descriptor that would carry it is unbuilt), so latest-state streams are kept the same
   * way. A keyed record still replaces its predecessor: the host daemon retracts a
   * superseded record before it emits the successor, which then finds the place free.
   */
  #makeRoom(share: string, r: LiveRecord, nowMs: number): boolean {
    if (share === UNTUNED) {
      this.#drop(UNTUNED, r, nowMs);
      return false;
    }
    const giver =
      this.#live.count(UNTUNED) > 0
        ? UNTUNED
        : this.#live.largestTuned()!.share;
    if (
      giver !== UNTUNED &&
      (giver === share || this.#live.count(giver) - this.#live.count(share) < 2)
    ) {
      this.#drop(share, r, nowMs);
      return false;
    }
    const oldest = this.#live.oldest(giver)!;
    this.#live.delete(oldest.idem);
    this.#drop(giver, oldest, nowMs);
    return true;
  }

  /** The live set dropped `r` from `share`: counted against it, and receive health says so. */
  #drop(share: string, r: LiveRecord, nowMs: number): void {
    const tuned = share !== UNTUNED;
    // A tuned record this binding read and could not keep: its station:stream breaks.
    if (tuned) this.#covBreak("live_overflow", r.item.station, r.item.stream);
    const at =
      tuned && !this.#omitted.has(share) ? this.#room(share, nowMs) : share;
    let o = this.#omitted.get(at);
    if (o === undefined) {
      o = {
        station: tuned && at !== OTHER_TUNED ? r.item.station : "",
        stream: tuned && at !== OTHER_TUNED ? r.item.stream : "",
        key: r.item.key,
        count: 0,
        from: nowMs,
        to: nowMs,
        until: 0,
        total: 0,
        pushable: 0,
        pushableTotal: 0,
        serial: ++this.#omittedSerial,
      };
      this.#omitted.set(at, o);
      this.#forgetDrops(at); // an earlier entry's, let go
    }
    if (o.until <= nowMs) {
      // The last window's records are all off air by now: a new one opens.
      o.count = 0;
      o.pushable = 0;
      o.from = nowMs;
      if (at === OTHER_TUNED) this.#otherPatterns.clear();
    }
    if (at === OTHER_TUNED) {
      for (const p of this.#tune) {
        if (tunes([p], r.item.station, r.item.stream))
          this.#otherPatterns.add(p);
      }
    }
    o.count += 1;
    o.to = nowMs;
    o.until = Math.max(o.until, r.localExpiryAt);
    o.total += 1;
    if (r.item.hop === 0 && r.item.wakeDerived === false) {
      o.pushable += 1;
      o.pushableTotal += 1;
      // No ear reads an untuned share's entry, so only a tuned drop is kept by name.
      if (tuned) {
        const { key, epoch, stream, seq } = r.item;
        this.#keepDrop(at, {
          n: o.pushableTotal,
          at: nowMs,
          until: r.localExpiryAt,
          key,
          epoch,
          stream,
          seq,
          class: r.item.class,
        });
      }
    }
    o.key = r.item.key;
    this.#count("live_overflow");
    this.#degrade(tuned ? "live_overflow_tuned" : "live_overflow_untuned");
  }

  /**
   * Keeps a tuned drop by name for delivery, within `MAX_DROPS` in all. Past it, the entry
   * holding the most gives up its oldest, so a flood on one stream can't push out another's.
   */
  #keepDrop(entry: string, drop: LiveDrop): void {
    let kept = this.#drops.get(entry);
    if (kept === undefined) this.#drops.set(entry, (kept = new Map()));
    kept.set(drop.n, drop);
    if (++this.#dropCount <= MAX_DROPS) return;
    let most = entry;
    for (const [other, drops] of this.#drops) {
      if (drops.size > this.#drops.get(most)!.size) most = other;
    }
    const drops = this.#drops.get(most)!;
    drops.delete(drops.keys().next().value!);
    if (drops.size === 0) this.#drops.delete(most);
    this.#dropCount -= 1;
  }

  /** An entry let go: the drops it kept by name go with it. */
  #forgetDrops(entry: string): void {
    this.#dropCount -= this.#drops.get(entry)?.size ?? 0;
    this.#drops.delete(entry);
  }

  /**
   * Where a tuned share with no entry yet counts its drops: its own entry, once there is
   * room for one. A full map first lets go of the entry whose window closed longest ago
   * (its records are all off air, and delivery, reading every second, has all but surely
   * counted them); only with every entry open do the drops go to the one shared count.
   */
  #room(share: string, nowMs: number): string {
    const tuned =
      this.#omitted.size -
      (this.#omitted.has(UNTUNED) ? 1 : 0) -
      (this.#omitted.has(OTHER_TUNED) ? 1 : 0);
    if (tuned < MAX_OMITTED_STREAMS) return share;
    let lapsed: string | undefined;
    let at = Infinity;
    for (const [key, o] of this.#omitted) {
      if (key === UNTUNED || key === OTHER_TUNED) continue;
      if (o.until <= nowMs && o.until < at) [lapsed, at] = [key, o.until];
    }
    if (lapsed === undefined) return OTHER_TUNED;
    this.#omitted.delete(lapsed);
    this.#forgetDrops(lapsed);
    return share;
  }

  /** A record of the live set was withdrawn: keep a mark of it while it would be on air. */
  #markWithdrawn(idem: string, reason: string, nowMs: number): void {
    const held = this.#live.get(idem);
    if (held === undefined || held.localExpiryAt <= nowMs) return;
    const item = held.item;
    this.#withdrawn.delete(idem);
    if (this.#withdrawn.size >= MAX_LIVE) {
      const oldest = this.#withdrawn.keys().next().value;
      if (oldest !== undefined) this.#withdrawn.delete(oldest);
    }
    this.#withdrawn.set(idem, {
      station: item.station,
      stream: item.stream,
      key: item.key,
      class: item.class,
      identity: `${item.key.toLowerCase()}:${item.epoch}:${item.stream}:${item.seq}`,
      reason,
      at: nowMs,
      until: held.localExpiryAt,
    });
  }

  /**
   * Everything live goes (a run ended, records were lost, delivery stopped). What the
   * live set dropped before is moot now: its windows close, and their reasons with them.
   */
  #dropLive(): void {
    this.#live.clear();
    for (const o of this.#omitted.values()) {
      o.count = 0;
      o.pushable = 0;
      o.until = 0;
    }
    this.#retuned.clear();
    this.#clearReason("live_overflow_tuned");
    this.#clearReason("live_overflow_untuned");
  }

  /**
   * Now, not since: a `live_overflow_*` reason holds while a record it counts would still
   * be on air, and lapses after. A `hello` that cleared it while one would be raises it again.
   */
  #syncOverflow(nowMs: number): void {
    for (const [reason, untuned] of [
      ["live_overflow_tuned", false],
      ["live_overflow_untuned", true],
    ] as const) {
      const open = [...this.#omitted].some(
        ([share, o]) => (share === UNTUNED) === untuned && o.until > nowMs,
      );
      if (!open) this.#clearReason(reason);
      else if (!this.healthReasons.includes(reason)) {
        if (this.health !== "failed" && this.health !== "stopped")
          this.health = "degraded";
        this.#reason(reason);
      }
    }
    for (const [pattern, r] of this.#retuned) {
      if (r.until <= nowMs) this.#retuned.delete(pattern);
    }
  }

  /**
   * The tune changed (every ear's patterns together). Records already live move to the
   * shares it gives them, and later ones are admitted against it. A newly tuned pattern
   * may have lost records while it was untuned: if the untuned share dropped any that
   * would still be on air, its records from before now may be missing, how many unknown,
   * and `hear` says so until they would all be off air.
   */
  retune(patterns: readonly string[], nowMs: number): void {
    const before = new Set(this.#tune);
    this.#tune = [...new Set(patterns)];
    this.#live.reshare((r) => this.#shareOf(r.item));
    const untuned = this.#omitted.get(UNTUNED);
    for (const pattern of this.#tune) {
      if (before.has(pattern) || untuned === undefined) continue;
      if (untuned.until > nowMs) {
        this.#retuned.set(pattern, {
          at: nowMs,
          dropped: untuned.count,
          until: untuned.until,
        });
      }
    }
    for (const pattern of this.#retuned.keys()) {
      if (!this.#tune.includes(pattern)) this.#retuned.delete(pattern);
    }
  }

  /** How many records are live now, in every share. */
  get liveSize(): number {
    return this.#live.size;
  }

  /**
   * The live set for `status`: its size and bound, what each share holds, and what it
   * dropped per share (tuned streams by `station:stream`, every untuned one as `untuned`).
   */
  liveStatus(nowMs: number): {
    size: number;
    max: number;
    shares: Record<string, number>;
    omitted: Record<
      string,
      { count: number; total: number; from: number; to: number; until: number }
    >;
  } {
    this.#syncOverflow(nowMs);
    return {
      size: this.#live.size,
      max: MAX_LIVE,
      shares: this.#live.counts(),
      omitted: Object.fromEntries(
        [...this.#omitted].map(([share, o]) => [
          share,
          {
            count: o.until > nowMs ? o.count : 0,
            total: o.total,
            from: o.from,
            to: o.to,
            until: o.until,
          },
        ]),
      ),
    };
  }

  /**
   * A `frame` record's fields, checked as §14.18.3–§14.18.4 require: `malformed`, or
   * undefined (counted) when well-formed but not deliverable, or the live record.
   * Live records and join-snapshot entries both come through here.
   *
   * `arrive` (coverage tracking, frond-ear#150 slice 2) is told of every item past the
   * validated verified/surface/item boundary, before its expiry and live-set decisions: one
   * that arrived expired, and one with no valid local expiry (as such, not an observation),
   * as well as one held. Its projection reads only the station name, stream, key id, epoch,
   * seq, `dedup` and local expiry: never the body, text, purpose, state key, lineage, body
   * ref, principal or idem. A record found malformed after the boundary is no arrival.
   */
  #parseFrame(
    rec: Obj,
    nowMs: number,
    origin: "live" | "snapshot" = "live",
    arrive?: (p: Projection) => void,
  ): LiveRecord | "malformed" | undefined {
    const f = rec.frame;
    const times = rec.times;
    const station = rec.station;
    if (
      !isObj(f) ||
      !isObj(times) ||
      !isObj(station) ||
      !str(rec.idem) ||
      !str(rec.admission) ||
      !str(rec.disposition) ||
      !str(station.name) ||
      !(station.principal === null || str(station.principal)) ||
      !str(f.key_id) ||
      !int(f.epoch) ||
      !(int(f.stream_id) || str(f.stream_id)) ||
      !(int(f.seq) || (str(f.seq) && /^\d{1,20}$/u.test(f.seq))) ||
      !(f.kind === "item" || f.kind === "pluck") ||
      !strOrNull(f.sha256) ||
      !intOrNull(f.bytes) ||
      !(rec.dedup === "first" || rec.dedup === "resurfaced") ||
      !isObj(rec.versions) ||
      // Null where the frame doesn't carry the field (§14.18.3, binary-canticle#79):
      // `stream` for an id with no known name, `class` for an unknown code or a
      // PLUCK, `hop` for a PLUCK. Present either way; a wrong type is malformed.
      !strOrNull(rec.stream) ||
      !strOrNull(rec.class) ||
      !str(rec.scope) ||
      !intOrNull(rec.hop)
    ) {
      return "malformed";
    }
    // The receipt pointers (`frame.sha256`, `frame.bytes`) exist exactly when the
    // frame was admitted: a frame refused before the ring has none (§14.18.3,
    // binary-canticle#79). A verified frame without them is malformed; a refusal
    // that carries them anyway is tolerated, and nothing here reads them.
    if (rec.admission === "verified" && (!str(f.sha256) || !int(f.bytes))) {
      return "malformed";
    }
    if (
      rec.admission !== "verified" ||
      rec.disposition !== "surface" ||
      f.kind !== "item"
    ) {
      const admission = ADMISSIONS.has(rec.admission) ? rec.admission : "other";
      this.#count(`not_deliverable_${admission}`);
      return undefined; // reaches at most the local ring and status (§14.18.4)
    }
    // A surfaced item always names its stream and class and carries a hop: the
    // receptor keeps an unnamed stream or unknown class at `ringbuffer_only`. A
    // `surface` record without them contradicts its own disposition; drop it
    // rather than render a null.
    if (!str(rec.stream) || !str(rec.class) || !int(rec.hop)) {
      return "malformed";
    }
    const identity =
      arrive === undefined
        ? undefined
        : {
            station: station.name,
            stream: rec.stream,
            key: f.key_id,
            epoch: f.epoch,
            seq: canonicalSeq(f.seq),
            origin:
              origin === "snapshot"
                ? ("snapshot" as const)
                : rec.dedup === "resurfaced"
                  ? ("resurfaced" as const)
                  : ("live" as const),
          };
    if (!int(times.local_expiry_at) || times.local_expiry_at <= nowMs) {
      this.#count("expired_on_arrival");
      if (identity !== undefined)
        arrive!(
          int(times.local_expiry_at)
            ? {
                ...identity,
                localExpiryAt: times.local_expiry_at,
                expired: true,
              }
            : { ...identity, localExpiryAt: null, expired: false },
        );
      return undefined; // never delivered without, or past, local_expiry_at
    }
    if (!int(times.issued_at) || !int(times.expires_at)) {
      return "malformed";
    }
    const body = isObj(rec.body) ? rec.body : undefined;
    const text = body && str(body.text) ? body.text : undefined;
    const ref = isObj(rec.body_ref) ? rec.body_ref : undefined;
    // §14.18.3 `flags`. An absent or mistyped `wake_derived` stays unknown, and
    // delivery never wakes on an unknown (fail closed); the others only label.
    const flags = isObj(rec.flags) ? rec.flags : {};
    const heardAt = int(times.heard_at) ? times.heard_at : nowMs;
    // δ̂ (the local clock minus the station's, §14.18.3 `times`), for when `age_ms` is missing.
    const offset = int(times.offset_ms) ? times.offset_ms : 0;
    const run = this.run!;
    const item: LiveItem = {
      station: station.name,
      key: f.key_id,
      stream: rec.stream,
      seq: String(f.seq),
      epoch: f.epoch,
      class: rec.class,
      scope: rec.scope,
      hop: rec.hop,
      purpose: str(rec.purpose) ? rec.purpose : undefined,
      issuedAt: times.issued_at,
      heardAt,
      expiresAt: times.expires_at,
      bodyBytes:
        text === undefined && body && int(body.size) ? body.size : undefined,
      stateKey: str(rec.state_key) ? rec.state_key : undefined,
      principal: str(station.principal) ? station.principal : undefined,
      root: rootOf(rec.lineage),
      text,
      ctype:
        body && (str(body.ctype) || int(body.ctype))
          ? body.ctype
          : text !== undefined
            ? 1
            : undefined,
      bodyRef:
        ref && str(ref.url) && str(ref.sha256)
          ? { url: ref.url, sha256: ref.sha256, size: String(ref.size ?? "?") }
          : undefined,
      ageMs: int(times.age_ms)
        ? times.age_ms
        : Math.max(0, nowMs - times.issued_at),
      // `age_ms` is the receptor's age at first hearing (§6.3 item 3); without it, the
      // first hearing less `issued_at`, corrected by δ̂, is the best there is.
      ageAtHearingMs: Math.max(
        0,
        int(times.age_ms) ? times.age_ms : heardAt - times.issued_at - offset,
      ),
      // A copy re-heard after the host receptor restarted (§14.18.3); a join snapshot's
      // entries are marked where they are read.
      ...(rec.dedup === "resurfaced" ? { origin: "resurfaced" as const } : {}),
      expiresInMs: times.local_expiry_at - nowMs,
      copies: 1,
      wakeDerived:
        typeof flags.wake_derived === "boolean"
          ? flags.wake_derived
          : undefined,
      refresh: flags.refresh === true,
      exercise: flags.exercise === true,
      bodyDigest:
        str(rec.state_key) && body && str(body.sha256)
          ? body.sha256.toLowerCase()
          : undefined,
      provenance: () => frameProvenance(rec, run, item, heardAt, offset),
    };
    const localExpiryAt = Math.min(
      times.local_expiry_at,
      nowMs + MAX_LOCAL_LIFE_MS,
    );
    if (identity !== undefined)
      arrive!({ ...identity, localExpiryAt, expired: false });
    return { idem: rec.idem, run, item, localExpiryAt };
  }

  /**
   * A `retract` of a record in the live set, for a reason that withdraws it (#67): kept
   * for delivery's withdrawn notes until the record's local expiry (one already past it
   * is never shown). The host's `expired` counts only for a class whose expiry is news.
   */
  #retracted(idem: string, reason: Json | undefined, nowMs: number): void {
    const r = this.#live.get(idem);
    if (
      r === undefined ||
      typeof reason !== "string" ||
      !NOTED_REASONS.has(reason) ||
      (reason === "expired" && !expiryIsNews(r.item.class))
    ) {
      return;
    }
    this.#keepWithdrawn(r, reason, nowMs, r.localExpiryAt, nowMs);
  }

  /**
   * A record still in the live set reached its local expiry (#67): the positive evidence
   * that it ran out on view, kept as an `expired` withdrawal for `EXPIRED_SHOWN_MS`, for a
   * class whose expiry is news. One a `retract` or a dropped link took out of the set
   * first never gets here, and neither does one that runs out while the link is down or
   * carried from an earlier connection that no snapshot confirmed: its `retract` may
   * have been missed.
   */
  #ranOut(r: LiveRecord, nowMs: number): void {
    if (r.carried === true || !expiryIsNews(r.item.class)) return;
    // Heard to its end only over a connection that is open, of a run that hasn't failed:
    // with the link down, a `retract` may be on its way unread.
    if (!this.#receiving || this.health === "failed") return;
    this.#keepWithdrawn(
      r,
      "expired",
      r.localExpiryAt,
      r.localExpiryAt + EXPIRED_SHOWN_MS,
      nowMs,
    );
  }

  /** One withdrawal for delivery to read until `until`, the newest `MAX_WITHDRAWALS` kept. */
  #keepWithdrawn(
    r: LiveRecord,
    reason: string,
    at: number,
    until: number,
    nowMs: number,
  ): void {
    for (const [id, w] of this.#withdrawals) {
      if (w.until <= nowMs) this.#withdrawals.delete(id);
    }
    this.#withdrawals.delete(r.idem);
    if (this.#withdrawals.size >= MAX_WITHDRAWALS) {
      this.#withdrawals.delete(this.#withdrawals.keys().next().value!);
    }
    const { station, key, stream, epoch, seq, class: cls } = r.item;
    this.#withdrawals.set(r.idem, {
      station,
      key,
      stream,
      epoch,
      seq,
      class: cls,
      reason,
      at,
      until,
    });
  }

  /**
   * Drop everything the previous run vouched for. A new run can't retract what the
   * last one heard, so its items, presence and datagram clock end with it; anything
   * still live comes back only through the new run's own frames (`dedup: resurfaced`),
   * after its `landing_state`. The last mute stays until that `landing_state` replaces
   * it (status only: nothing is delivered before it anyway).
   */
  #endRun(): void {
    this.#dropLive();
    this.#landingSeen = false;
    this.presence.clear();
    this.lastDatagramAt = undefined;
    this.noDatagrams = false;
  }

  #prune(nowMs: number): void {
    this.#live.expire(nowMs, (r) => this.#ranOut(r, nowMs));
  }

  #degrade(reason: string): void {
    if (this.health !== "failed") this.health = "degraded";
    this.#reason(reason);
    this.#count(reason);
  }

  /** `counter`: the count to raise, when `reason` is the sender's (a `fatal`'s). */
  #fail(reason: string, nowMs: number, counter = reason): void {
    this.health = "failed";
    this.#reason(reason);
    this.#count(counter);
    if (!this.#failedHere)
      this.lastFailure = { reason, at: nowMs, run: this.run ?? null };
    this.#failedHere = true;
  }

  /** One reason no longer holds; a degraded receive with none left is ok again. */
  #clearReason(reason: string): void {
    this.healthReasons = this.healthReasons.filter((r) => r !== reason);
    if (this.health === "degraded" && this.healthReasons.length === 0)
      this.health = "ok";
  }

  /** Receive health says `joined_late` (§14.18.3 "Join snapshot"). */
  get joinedLate(): boolean {
    return this.healthReasons.includes("joined_late");
  }

  #reason(reason: string): void {
    if (this.healthReasons.includes(reason)) return;
    if (this.healthReasons.length >= MAX_REASONS) this.healthReasons.shift();
    this.healthReasons.push(reason);
  }

  /** The transport closed: a run that ended without `bye` is a failed receive. */
  closed(nowMs: number): void {
    // An interrupted snapshot is never authoritative: nothing held is applied.
    this.#snapHeld = [];
    this.#snapBytes = 0;
    // A reconnect attempt that never opened, or carried nothing, ends no run: a
    // crash counts once, however many attempts the restart takes.
    if (!this.#receiving) return;
    this.#receiving = false;
    // The binding dropped this connection itself, over a bootstrap or join snapshot it
    // couldn't read, and has counted why: the host daemon didn't exit.
    if (this.#conn === "lost") return;
    if (!this.#byeSeen && this.run !== undefined)
      this.#fail("exit_without_bye", nowMs);
  }

  /**
   * A connection to the host daemon opened (every one, the first included). It
   * starts with §14.18.3's bootstrap: `hello`, then the run's latest `landing_state`.
   * Records between connections are lost, so a retract or a mute may have been
   * missed: nothing held so far is shown again unless this connection's join snapshot
   * confirms it (or, truncated, leaves it alone), and nothing is delivered before this
   * connection's `landing_state`. `joinSnapshot`: the transport sent the
   * `join_snapshot` request as this connection's first line.
   */
  reconnected(options: { joinSnapshot?: boolean } = {}): void {
    this.#runFromHello = false;
    for (const r of this.#live.values()) r.carried = true;
    this.#landingSeen = false;
    this.#conn = "hello";
    this.#failedHere = false;
    this.#snapAsked = options.joinSnapshot === true;
    this.snapshotState = "not_asked";
    this.snapshotOmitted = undefined;
    this.snapshotFrames = undefined;
    this.#snapW = undefined;
    this.#snapHeld = [];
    this.#snapBytes = 0;
  }

  /**
   * What one ear hears now, through its `station:stream` tune, and what the live set
   * dropped that the ear would hear: per tuned stream (each with its `total` and latest
   * drops, for delivery), the shared count past `MAX_OMITTED_STREAMS` when a pattern of
   * this ear's took in a stream it counts, the untuned share's open window, and patterns
   * tuned while it was dropping records.
   */
  hearView(
    patterns: readonly string[],
    nowMs: number,
    listening: boolean,
  ): HearView {
    const view = this.#view(patterns, nowMs, listening, (r) => ({
      ...r.item,
      expiresInMs: r.localExpiryAt - nowMs,
      ageMs: Math.max(r.item.ageMs, nowMs - r.item.issuedAt),
    }));
    // Delivery's withdrawals (#67), after `#view` has kept what ran out this read.
    const withdrawals = [...this.#withdrawals.values()].filter(
      (w) => w.until > nowMs && tunes(patterns, w.station, w.stream),
    );
    return withdrawals.length > 0 ? { ...view, withdrawals } : view;
  }

  /**
   * `hearView` for the guide (binary-canticle RFC-0002 §3.3): the same records, metadata
   * only, read field by field so no payload, purpose, state key, body ref or provenance is
   * touched; and what holds the board empty (a host MUTE, records lost, no landing state).
   */
  guideView(
    patterns: readonly string[],
    nowMs: number,
    listening: boolean,
  ): GuideSourceView {
    const meta = (r: LiveRecord): GuideItem => {
      const it = r.item;
      return {
        station: it.station,
        key: it.key,
        stream: it.stream,
        seq: it.seq,
        epoch: it.epoch,
        class: it.class,
        heardAt: it.heardAt,
        ageMs: Math.max(it.ageMs, nowMs - it.issuedAt),
        expiresInMs: r.localExpiryAt - nowMs,
      };
    };
    const others: LiveRecord[] = [];
    const view = this.#view(patterns, nowMs, listening, meta, others);
    const live = this.health !== "failed" && this.health !== "stopped";
    // `withdrawals` is the note evidence `hear` keeps (#134), not guide metadata (#138).
    const { withdrawals: _hearOnly, ...guideView } = view;
    return {
      ...guideView,
      untuned: others.map(meta),
      ...(this.mute !== null ? { hostMute: { ...this.mute } } : {}),
      ...(this.healthReasons.includes("records_lost")
        ? { recordsLost: true }
        : {}),
      ...(listening && live && !this.#landingSeen
        ? { awaitingLanding: true }
        : {}),
    };
  }

  #view<T>(
    patterns: readonly string[],
    nowMs: number,
    listening: boolean,
    project: (r: LiveRecord) => T,
    /** Gets the records this view would show but `patterns` doesn't tune (the guide's). */
    others?: LiveRecord[],
  ): Omit<HearView, "items" | "capability"> & { items: T[] } {
    const tuned = (station: string, stream: string) =>
      tunes(patterns, station, stream);
    this.#syncOverflow(nowMs);
    const view = (share: string, o: LiveOmission): LiveOmission => ({
      ...o,
      ...(o.until > nowMs ? {} : { count: 0, pushable: 0 }),
      drops: [...(this.#drops.get(share)?.values() ?? [])],
    });
    const omitted = [...this.#omitted]
      .filter(
        ([share, o]) =>
          share !== UNTUNED &&
          share !== OTHER_TUNED &&
          tuned(o.station, o.stream),
      )
      .map(([share, o]) => view(share, o));
    const other = this.#omitted.get(OTHER_TUNED);
    const otherHeard =
      other !== undefined &&
      [...this.#otherPatterns].some((p) => patterns.includes(p));
    const untuned = this.#omitted.get(UNTUNED);
    const retuned = [...this.#retuned]
      .filter(([pattern]) => patterns.includes(pattern))
      .map(([pattern, r]) => ({ pattern, ...r }));
    const live = this.health !== "failed" && this.health !== "stopped";
    const deliverable =
      listening && live && this.#landingSeen && this.mute === null;
    const items: T[] = [];
    for (const [idem, r] of this.#live.entries()) {
      if (r.localExpiryAt <= nowMs) {
        this.#live.delete(idem);
        this.#ranOut(r, nowMs);
        continue;
      }
      if (r.carried || !deliverable) continue;
      if (tuned(r.item.station, r.item.stream)) items.push(project(r));
      else others?.push(r);
    }
    const withdrawn: WithdrawnMark[] = [];
    for (const [idem, mark] of this.#withdrawn) {
      if (mark.until <= nowMs) this.#withdrawn.delete(idem);
      else if (tuned(mark.station, mark.stream)) withdrawn.push({ ...mark });
    }
    const link = this.link(listening);
    const blind = link.blind;
    return {
      now: nowMs,
      tuned: patterns.length > 0,
      listening: link.listening,
      ...(link.ended ? { ended: true } : {}),
      blind,
      ...(this.breaker !== undefined ? { breaker: this.breaker } : {}),
      lastDatagramAt: this.lastDatagramAt,
      ...(this.joinedLate
        ? {
            joinedLate: {
              snapshot: this.snapshotState,
              ...(this.snapshotOmitted !== undefined
                ? { omitted: this.snapshotOmitted }
                : {}),
            },
          }
        : {}),
      stations: [...this.presence].map(([name, state]) => ({
        name,
        presence: blind ? "unknown" : state,
      })),
      items,
      ...(omitted.length > 0 ? { omitted } : {}),
      ...(otherHeard ? { otherOmitted: view(OTHER_TUNED, other) } : {}),
      ...(untuned !== undefined && untuned.until > nowMs
        ? {
            untunedOmitted: {
              count: untuned.count,
              from: untuned.from,
              to: untuned.to,
              until: untuned.until,
            },
          }
        : {}),
      ...(retuned.length > 0 ? { retuned } : {}),
      ...(withdrawn.length > 0 ? { withdrawn } : {}),
    };
  }
}
