// Receiver coverage intervals (frond-ear#150 slices 0, 1 and 2; 🌫's design cut and scope yes).
//
// What an interval says, and all it says: this ear's stated local observation path for one
// concrete station:stream was available, unbroken, from `from` through `through`. It never
// says nothing arrived, that every UDP emission reached the host daemon, or that a station was
// healthy. The output vocabulary is `evidence` and `unknown`; nothing here says `quiet`.
// Signal accounting (what arrived while an interval was open: slice 2, off by default) is
// coverage-signals.ts, driven from here: each interval has one window, and the export with it
// on is coverage-export/1.
//
// Slice 0, the source contract: a source that can vouch for its path (`host-daemon/1`, the
// record v1 client) calls `CoverageHooks.step` synchronously from inside its own processing,
// once per event (a connect attempt, a connection, a line read, a close, a stop, an applied
// tune), after the consumer has finished with it and before control returns to the event loop,
// so no export or delivery can observe a state the recorder has not. Each step carries one
// captured condition: the status word and the guide's listener word from the same derivation
// status() and guideView() use, read in the same synchronous step. A source that can't supply
// the contract (the embedded UDP listener: no replay-completeness proof) is `unproven`, and the
// recorder never opens an interval for it.
//
// Slice 1, the recorder:
// - Subjects are keyed by ear + concrete station:stream. A concrete tune pattern tracks its
//   subject from the applied tune; a `*:stream` pattern tracks only stations a record was
//   admitted for. At most `subjects` are tracked; the rest are counted as not tracked, and a
//   tracked subject is never evicted to make room.
// - An interval is keyed by the subject + boot (this recorder's database, bumped per open) +
//   host run + connection generation, with the ear's applied-tune version and the subject's
//   admitted station key bound to it. Any change of either closes it; nothing merges across.
// - An interval opens only on a step that certifies completed processing: a record read in
//   rec_seq order (or the join snapshot's end) while the captured condition is §1's words for
//   host-daemon (status connected, guide listening, bootstrap and landing done, the join
//   snapshot complete, receive health ok, or degraded only by loss words whose events were
//   already recorded as breaks, no host mute, breaker closed) and the ear's applied tune takes
//   the subject in. `through` moves only on such steps: no timer, poll or status read extends
//   it, so a quiet transport stays at its last certified step.
// - After a break of the whole transport the recorder can't rule out (a gap, a malformed
//   record, a link or receiver failure, a missed step), nothing opens until the source marks a
//   fresh baseline: a complete join snapshot, or a new run read in order from its hello.
//   Clearing a health word alone attests nothing.
// - Breaks are ordered hooks from the consumer itself (a forward rec_seq gap, a malformed,
//   unknown or out-of-order record, a live-set drop, a limit event, a receiver failure, a
//   health reason raised), not a reading of health reasons afterwards: the consumer's reason
//   list is capped and cleared by recovery, and neither may erase a break. A subject broken on
//   a step can't reopen on that same step.
// - The recorder checks its own input: a skipped or repeated step, monotonic time going back,
//   wall time disagreeing with monotonic time by more than `clockSkewMs`, or a step delivered
//   more than `maxLagMs` after the source stamped it closes every interval.
// - Durability: every open and close, and every drop, is written when it happens; `through`
//   is written at each checkpoint (every `checkpointMs`, and at close), after that
//   checkpoint's bound pass. Every write is one transaction that carries the counters as they
//   stand, so a mark in the file (a close, a drop against its subject) never lands without
//   the counts made with it, and a failed write lands neither (frond-ear#162). A count made
//   with no row change (a break with nothing open, a refusal, `over_budget`) reaches the file
//   with the next write that works, at the latest the next working checkpoint; an abrupt end
//   before that loses such counts, and never one that goes with a mark in the file. (While
//   writes fail, marks and their counts are lost together.) After an abrupt end, the next
//   start closes each interval left open at its last checkpointed `through` (daemon_restart),
//   claims nothing after it, holds the bounds, and writes the result. A failed write closes
//   everything (durability_failed), and nothing opens again until a write works: the
//   recovering checkpoint replaces the file's rows with exactly what memory holds, bounds
//   already held, and only then is the store durable again. A start whose restore fails
//   (`restored: false`, `restore_failed`), a stored boot or counters that aren't counts
//   included, and any stored row outside its column rules (one bad row refuses them all,
//   frond-ear#164), writes nothing at all, so no history it never read is replaced and no row is
//   made under a boot it never read; the boot is taken only after everything is read and
//   checked, in one transaction. Each checkpoint tries the restore again, and the first that
//   reads the file recovers from that history (frond-ear#162, 🌫 on #161). Until then the
//   export's counts and subject fields describe this start's memory, not the file.
// - Bounds (🌫's defaults, whichever comes first): 64 subjects, 128 rows per subject (its open
//   interval included), 7 days, 8192 rows in all (subject markers and open rows included), and
//   4 MiB of accounted metadata (each row's JSON as stored). The oldest closed interval goes
//   first, always counted against its own subject (`dropped`, `retained_from`); with no closed
//   row left, the oldest-started open interval closes (`limit_event`) and goes. The row and
//   byte bounds hold after every step, checkpoint and start, and while writes fail. `through`
//   moving grows an open row between checkpoints without being accounted, so memory can be
//   past the byte bound by that growth until the next checkpoint re-accounts it (the file's
//   rows are at their last checkpoint, which held it). Subject markers alone can't give way:
//   past the bound with nothing else left, that is counted (`over_budget`), nothing opens or
//   is admitted, and it stays past the bound. The subject bound applies to admission: a start
//   with fewer `subjects` configured keeps the subjects it already tracks. Retention is judged
//   against the last step's time, at each checkpoint and export, so a start applies it from
//   its first step. An open interval older than the horizon has its start trimmed to it,
//   never kept as a loophole.
// - Ownership (🌿 on #152): coverage.db carries its daemon's identity (`coverageOwner`: the
//   resolved database path and the endpoint). A file another daemon owns, or one with rows
//   and no owner, is refused at open, so two daemons sharing a state directory never take
//   each other's intervals as their own.
// - Export (`coverage-export/0`): one captured view per first page, at cut T, the
//   time of the last step the recorder processed. Every later page is served from that same
//   captured view, so changes after T can't splice into it; a source generation or applied
//   tune that moved since T refuses the page instead, and so does an expired view. Times,
//   reasons and counters only: no payload, key ids, paths or run ids (a run is a short tag).
// - Signals (`coverage-export/1`, `canticle.coverage.signals`): each step's arrivals are taken
//   in their place among its breaks. Every write that carries an interval's `through` carries
//   its window's pending rows and counts in the same transaction (`#persist`), and no other
//   write carries them, so `through` is never durable ahead of an arrival it covers and
//   nothing durable is past it. Off, nothing of it runs, no table is made, and the export is
//   /0 byte for byte.

import { createHash, randomBytes } from "node:crypto";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

import type { StructuredLogger } from "../logger.ts";
import { CoverageArrival } from "./coverage-arrival.ts";
import {
  type Deferral,
  DEFAULT_SIGNAL_BOUNDS,
  SIGNAL_COUNTERS,
  type SignalBounds,
  type SignalDelta,
  SignalLedger,
  type SignalSnapshot,
  type SignalWindow,
} from "./coverage-signals.ts";
import { tunes } from "./tune.ts";

export const COVERAGE_EXPORT_KIND = "coverage-export/0";
/** The export with signal accounting (slice 2): a separate kind, so a /0 reader refuses it. */
export const COVERAGE_EXPORT_KIND_SIGNALS = "coverage-export/1";
/** One page of one window's admission cursor. */
export const COVERAGE_SIGNALS_KIND = "coverage-signals/1";

/**
 * A daemon start's cursor tag: 16 bytes as four groups of 8 lowercase hex digits joined by
 * `+` (frond-ear#167). Printed whole, a 32-digit hex run is key-id shaped and the CLI's
 * identity pass (house-cli.ts `identityShape`) would refuse every page that carries it; `+` is
 * not one of the separators that pass joins, so no group meets another, or a cursor's numbers,
 * in a run of 16 hex or 17 decimal digits.
 */
export function startTag(bytes: Uint8Array): string {
  if (bytes.length !== 16) throw new RangeError("a start tag is 16 bytes");
  return (Buffer.from(bytes).toString("hex").match(/.{8}/gu) ?? []).join("+");
}

export {
  DEFAULT_SIGNAL_BOUNDS,
  type SignalBounds,
} from "./coverage-signals.ts";
/** The contract a source states: it can vouch for its path, or it can't. */
export type CoverageContract = "host-daemon/1" | "unproven";

export interface CoverageBounds {
  subjects: number;
  perSubject: number;
  retentionMs: number;
  global: number;
  bytes: number;
  pageRows: number;
  /** Captured export views kept at once, and for how long. */
  views: number;
  viewTtlMs: number;
  /** A station or stream name longer than this is not tracked. */
  nameChars: number;
  checkpointMs: number;
  clockSkewMs: number;
  maxLagMs: number;
}

export const DEFAULT_COVERAGE_BOUNDS: CoverageBounds = {
  subjects: 64,
  perSubject: 128,
  retentionMs: 7 * 24 * 60 * 60 * 1_000,
  global: 8_192,
  bytes: 4 * 1024 * 1024,
  pageRows: 128,
  views: 4,
  viewTtlMs: 60_000,
  nameChars: 128,
  checkpointMs: 5_000,
  clockSkewMs: 2_000,
  maxLagMs: 1_000,
};

/** Why an interval closed, or why a subject has no evidence. A closed list. */
export const CLOSE_REASONS = [
  "link_down",
  "link_disagreement",
  "unknown_state",
  "source_ended",
  "not_listening",
  "awaiting_landing",
  "joined_late",
  "receiver_unhealthy",
  "host_mute",
  "breaker_not_closed",
  "untuned",
  "policy_changed",
  "subject_rebound",
  "sequence_gap",
  "malformed_record",
  "live_overflow",
  "limit_event",
  "unclassified_event",
  "run_changed",
  "connection_changed",
  "clean_stop",
  "daemon_restart",
  "retention_expired",
  "clock_jump",
  "recorder_gap",
  "recorder_invariant",
  "durability_failed",
  "source_unproven",
] as const;
export type CloseReason = (typeof CLOSE_REASONS)[number];
const REASON_SET = new Set<string>(CLOSE_REASONS);

export type ListenerWord = "listening" | "not listening" | "ended" | "blind";

/** The guide's listener word, from the fields a source view carries (guide.ts reads it too). */
export function listenerWord(view: {
  ended?: boolean;
  listening: boolean;
  blind: boolean;
}): ListenerWord {
  return view.ended
    ? "ended"
    : !view.listening
      ? "not listening"
      : view.blind
        ? "blind"
        : "listening";
}

/** One captured reading of the source, taken in the step it rides on. */
export interface CoverageCondition {
  source: "host-daemon" | "embedded";
  /** The word status() prints as `state`. */
  state: string;
  /** The word the guide prints as `listener`, through `listenerWord`. */
  listener: ListenerWord;
  /** Bootstrap read and this run's landing_state seen on this connection. */
  landed: boolean;
  snapshot: string;
  health: string;
  /** The receive health reasons that stand (the consumer's capped list, as it is now). */
  reasons: readonly string[];
  muted: boolean;
  breaker: string | null;
  run: string | null;
  /** This source's connection generation: 1 for its first connection, and so on. */
  conn: number;
}

export interface CoverageBreak {
  reason: CloseReason;
  /** Both set: one concrete station:stream. Neither: every subject on this source. */
  station?: string;
  stream?: string;
  /** It came before this step's fresh baseline (a rejoin's loss, then its snapshot). */
  prior?: true;
}

export interface CoverageStep {
  /** 1, 2, 3 … per source instance: a skip means steps were lost. */
  seq: number;
  /** Wall clock, ms: for correlation only. */
  at: number;
  /** Monotonic clock, ms: what durations and ordering are judged by. */
  mono: number;
  cause: "tune" | "attempt" | "connect" | "line" | "close" | "stop";
  condition: CoverageCondition;
  breaks: CoverageBreak[];
  /** Records admitted to the live set in this step: identity metadata only. */
  admissions: Array<{ station: string; stream: string; key: string }>;
  /** Verified surface items this step read, in order with its breaks (slice 2). */
  arrivals?: readonly CoverageArrival[];
  /** A record processed in rec_seq order, or the join snapshot's end, in this step. */
  progress?: { recSeq: number };
  /**
   * This step established a fresh baseline: a complete join snapshot applied on this
   * connection, or a new run's landing_state read in order from its hello.
   */
  baseline?: true;
  /** The tune this source applies, per ear (its start, and any change). */
  tune?: Record<string, readonly string[]>;
}

export interface CoverageHooks {
  step(step: CoverageStep): void;
}

/**
 * Receive health reasons that record what already happened, not what holds now. Each one's
 * event reached the recorder as an ordered break when it happened (a gap, a run that ended
 * without bye, a live-set drop), and a rejoin keeps records_lost standing by design
 * (records.ts), so they don't bar coverage after a fresh baseline. Any other reason does,
 * a future one included.
 */
const HISTORICAL_REASONS = new Set([
  "records_lost",
  "run_restarted_without_bye",
  "live_overflow_tuned",
  "live_overflow_untuned",
]);

/** Verdicts after which only a fresh baseline lets coverage open again. */
const NEEDS_BASELINE = new Set<CloseReason>([
  "link_down",
  "link_disagreement",
  "unknown_state",
  "source_ended",
  "receiver_unhealthy",
  "awaiting_landing",
  "joined_late",
  "source_unproven",
]);
/** Breaks for every subject that don't need one: the recorder saw every step in order. */
const NO_BASELINE_NEEDED = new Set<CloseReason>([
  "clock_jump",
  "durability_failed",
  "clean_stop",
]);

/** `ok`, or the reason the captured condition can't open or extend coverage. */
export function conditionVerdict(
  c: CoverageCondition,
): { ok: true } | { ok: false; reason: CloseReason } {
  const no = (reason: CloseReason) => ({ ok: false as const, reason });
  if (c.source !== "host-daemon") return no("source_unproven");
  if (!["connecting", "connected", "backoff", "stopped"].includes(c.state))
    return no("unknown_state");
  if (!["listening", "not listening", "ended", "blind"].includes(c.listener))
    return no("unknown_state");
  const linkUp = c.state === "connected";
  const live = c.health !== "failed" && c.health !== "stopped";
  // The two words come from one derivation; any pair it can't produce is a contradiction.
  if (!linkUp && (c.listener === "listening" || c.listener === "blind"))
    return no("link_disagreement");
  if (linkUp && live && c.listener === "not listening")
    return no("link_disagreement");
  if ((c.listener === "ended") !== (c.health === "stopped"))
    return no("link_disagreement");
  if (!linkUp) return no("link_down");
  if (c.listener === "ended") return no("source_ended");
  if (c.health === "failed") return no("receiver_unhealthy");
  if (c.listener !== "listening") return no("not_listening");
  if (!c.landed || c.run === null) return no("awaiting_landing");
  if (c.snapshot !== "complete") return no("joined_late");
  if (c.health !== "ok" && c.health !== "degraded")
    return no("receiver_unhealthy");
  if (c.reasons.some((r) => !HISTORICAL_REASONS.has(r)))
    return no("receiver_unhealthy");
  if (c.health === "degraded" && c.reasons.length === 0)
    return no("receiver_unhealthy");
  if (c.muted) return no("host_mute");
  if (c.breaker !== "closed") return no("breaker_not_closed");
  return { ok: true };
}

interface Interval {
  id: number;
  subject: number;
  boot: number;
  run: string | null;
  conn: number;
  policy: number;
  key: string | null;
  fromAt: number;
  fromMono: number;
  trimmed: boolean;
  throughAt: number;
  throughMono: number;
  throughRecSeq: number;
  closedAt: number | null;
  reason: CloseReason | null;
  bytes: number;
  /** `through` moved since the last checkpoint. */
  dirty: boolean;
}

interface Subject {
  id: number;
  ear: string;
  station: string;
  stream: string;
  key: string | null;
  trackedSince: number;
  dropped: number;
  /** The end of the newest dropped interval: nothing before it is retained. */
  droppedThrough: number | null;
  open: Interval | null;
  /** Closed intervals, oldest first. */
  closed: Interval[];
  bytes: number;
}

/** What the store holds after a restore. */
export interface CoverageSnapshot {
  boot: number;
  counters: Record<string, number>;
  subjects: Array<Omit<Subject, "open" | "closed" | "bytes">>;
  intervals: Array<Omit<Interval, "bytes" | "dirty">>;
  /** Signal accounting's rows, when the restore was asked for them. */
  signals?: SignalSnapshot;
}

/**
 * One daemon's coverage identity: its database (resolved) and its endpoint (the unix socket,
 * resolved, or TCP host:port). Two daemons sharing a state directory differ in both.
 */
export function coverageOwner(daemon: {
  databasePath: string;
  endpoint: string;
}): string {
  const endpoint =
    daemon.endpoint.startsWith("/") || daemon.endpoint.startsWith(".")
      ? resolve(daemon.endpoint)
      : daemon.endpoint;
  return createHash("sha256")
    .update(JSON.stringify([resolve(daemon.databasePath), endpoint]), "utf8")
    .digest("hex")
    .slice(0, 32);
}

/**
 * Why a restore refused the file, as a fixed word (frond-ear#164): what the log and the
 * export may say. The message is fixed text too; neither ever carries the file's content.
 */
export type CoverageRestoreReason =
  | "boot_not_count"
  | "rows_without_boot"
  | "counters_not_json"
  | "counters_not_counts"
  | "signal_counters_not_json"
  | "signal_counters_not_counts"
  | "subject_row_invalid"
  | "interval_row_invalid"
  | "signal_row_invalid";

/** The stored account can't be read back: an ordinary restore failure. */
export class CoverageRestoreError extends Error {
  readonly reason: CoverageRestoreReason;
  constructor(reason: CoverageRestoreReason, message: string) {
    super(message);
    this.reason = reason;
  }
}

// What a stored row's column may hold (frond-ear#164, 🌫 on #163). A row with any column
// outside its rule refuses the whole restore: nothing coerces it, nothing half-applies it.
type ColumnRule = (v: unknown) => boolean;
const safeInt = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v);
const isInt: ColumnRule = safeInt;
const isCount: ColumnRule = (v) => safeInt(v) && v >= 0;
const isId: ColumnRule = (v) => safeInt(v) && v >= 1;
/** Wall-clock ms the export can print: inside what a Date holds. */
const isTime: ColumnRule = (v) => safeInt(v) && v >= 0 && v <= 8.64e15;
const isMono: ColumnRule = (v) => typeof v === "number" && Number.isFinite(v);
const isText: ColumnRule = (v) => typeof v === "string";
const isFlag: ColumnRule = (v) => v === 0 || v === 1;
const orNull =
  (rule: ColumnRule): ColumnRule =>
  (v) =>
    v === null || rule(v);

const SUBJECT_ROW: Record<string, ColumnRule> = {
  id: isId,
  ear: isText,
  station: isText,
  stream: isText,
  key: orNull(isText),
  tracked_since: isTime,
  dropped: isCount,
  dropped_through: orNull(isTime),
};
// `boot` and `subject` are checked against the file too (no later boot, a stored subject).
// A reason word this build doesn't know is read as recorder_invariant, the stricter reading.
// Every rule takes at least what the recorder writes from input it accepts, or a file it wrote
// could never be read again (🌿 on #166): `through_rec_seq` is the host's rec_seq, which the
// record client takes as any safe integer, negatives included.
const INTERVAL_ROW: Record<string, ColumnRule> = {
  id: isId,
  subject: isId,
  boot: isId,
  run: orNull(isText),
  conn: isCount,
  policy: isCount,
  key: orNull(isText),
  from_at: isTime,
  from_mono: isMono,
  trimmed: isFlag,
  through_at: isTime,
  through_mono: isMono,
  through_rec_seq: isInt,
  closed_at: orNull(isTime),
  reason: orNull(isText),
};
// Signal rows: every number a safe integer, every local time a date; words this build can't
// read are already read as the stricter one (readSignals), and a row whose window or subject
// is gone is the ledger's to drop and count. `local_expiry_at` is the record's own, which can be
// any safe integer for an item expired on arrival (records.ts): this build accounts only one a
// Date can hold, but an older one may have stored any, and its window is closed, never printed.
const SIGNAL_ROWS: Record<string, Record<string, ColumnRule>> = {
  signal_subjects: {
    subject: isInt,
    next_adm: isInt,
    overrun_until: orNull(isInt),
    overrun_reason: orNull(isText),
    log_dropped: isInt,
  },
  signal_windows: {
    interval: isInt,
    subject: isInt,
    adm_base: isInt,
    state: isText,
    reason: orNull(isText),
    novel: isInt,
    repeats: isInt,
    seeded: isInt,
    late: isInt,
    expired: isInt,
    last_novel_at: orNull(isTime),
    adm_from: orNull(isInt),
    adm_through: orNull(isInt),
    hi_epoch: orNull(isInt),
    hi_seq: orNull(isText),
  },
  signal_rows: {
    subject: isInt,
    adm: isInt,
    win: isInt,
    observed_at: isTime,
    rec_seq: orNull(isInt),
    epoch: isInt,
    seq: isText,
    origin: isText,
    late: isFlag,
    expired: isFlag,
    local_expiry_at: isInt,
  },
  signal_dedup: { subject: isInt, id: isText, until: isInt },
};

/** Every row read against its rule; any row outside it refuses the restore, as `reason`. */
function checkRows(
  rows: ReadonlyArray<Record<string, unknown>>,
  rule: Record<string, ColumnRule>,
  reason: CoverageRestoreReason,
  table: string,
): void {
  for (const row of rows) {
    if (badColumns(row, rule).length > 0)
      throw new CoverageRestoreError(
        reason,
        `coverage.db: a stored ${table} row is not valid`,
      );
  }
}

/** The columns of `row` outside `rule`: their names, never their values. */
function badColumns(
  row: Record<string, unknown>,
  rule: Record<string, ColumnRule>,
): string[] {
  return Object.entries(rule)
    .filter(([column, ok]) => !ok(row[column]))
    .map(([column]) => column);
}

/**
 * What an interval row gets wrong against the rest of the file: a boot later than the stored
 * one (`held`, when that is a count), a subject the file doesn't hold, a close without a
 * reason or a reason without a close. Names only.
 */
function intervalFaults(
  r: Record<string, unknown>,
  held: number | null,
  subjectIds: ReadonlySet<unknown>,
): string[] {
  const out: string[] = [];
  if (held !== null && typeof r.boot === "number" && r.boot > held)
    out.push("boot (later than the stored boot)");
  if (!subjectIds.has(r.subject)) out.push("subject (not a stored subject)");
  if ((r.closed_at === null) !== (r.reason === null))
    out.push("closed_at/reason (one without the other)");
  return out;
}

/** One stored row outside its rules, as `coverage-validate` prints it. */
export interface CoverageRowFault {
  table: string;
  rowid: number;
  /** The row's `id`, for the subjects and intervals tables. */
  id: number | null;
  columns: string[];
}

/**
 * Every stored row outside the restore's own rules (frond-ear#164; 🌿's finder on #166): the
 * table, the rowid, the id and the failing columns, never a value. Read-only; the verdict is
 * still the restore's, this only says where to look.
 */
export function coverageRowFaults(db: DatabaseSync): CoverageRowFault[] {
  const tables = new Set(
    (
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all() as Array<{
        name: string;
      }>
    ).map((t) => t.name),
  );
  const boot = (
    db.prepare("SELECT v FROM meta WHERE k = 'boot'").get() as
      | { v: unknown }
      | undefined
  )?.v;
  const held =
    typeof boot === "string" &&
    /^\d+$/u.test(boot) &&
    Number.isSafeInteger(Number(boot))
      ? Number(boot)
      : null;
  const rows = (table: string) =>
    tables.has(table)
      ? (db
          .prepare(`SELECT rowid AS rowid_, * FROM ${table} ORDER BY rowid`)
          .all() as Array<Record<string, unknown>>)
      : [];
  const subjectRows = rows("subjects");
  const subjectIds = new Set(subjectRows.map((r) => r.id));
  const faults: CoverageRowFault[] = [];
  const add = (
    table: string,
    r: Record<string, unknown>,
    columns: string[],
  ) => {
    if (columns.length > 0)
      faults.push({
        table,
        rowid: Number(r.rowid_),
        id:
          (table === "subjects" || table === "intervals") &&
          typeof r.id === "number"
            ? r.id
            : null,
        columns,
      });
  };
  for (const r of subjectRows) add("subjects", r, badColumns(r, SUBJECT_ROW));
  for (const r of rows("intervals"))
    add("intervals", r, [
      ...badColumns(r, INTERVAL_ROW),
      ...intervalFaults(r, held, subjectIds),
    ]);
  for (const [table, rule] of Object.entries(SIGNAL_ROWS))
    for (const r of rows(table)) add(table, r, badColumns(r, rule));
  return faults;
}

/**
 * Stored counts: absent is none; anything but an object of counts is refused. A parse error
 * is replaced, never passed on: its message can quote the stored text.
 */
function readCounts(
  text: string | undefined,
  what: "counters" | "signal_counters",
): Record<string, number> {
  if (text === undefined) return {};
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new CoverageRestoreError(
      `${what}_not_json`,
      `coverage.db: the stored ${what} are not JSON`,
    );
  }
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value) ||
    !Object.values(value).every((n) => Number.isSafeInteger(n) && n >= 0)
  )
    throw new CoverageRestoreError(
      `${what}_not_counts`,
      `coverage.db: the stored ${what} are not counts`,
    );
  return value as Record<string, number>;
}

/** coverage.db belongs to another daemon, or to none that can be known. */
export class CoverageOwnerError extends Error {}

/**
 * The recorder's own SQLite file, owned by one daemon (`owner`). Every method throws on a
 * failed write; the recorder turns that into `durability_failed`.
 */
export class CoverageStore {
  readonly #db: DatabaseSync;
  /** How many `atomic` calls are running (the outermost owns the transaction). */
  #depth = 0;
  /** A write in the running transaction failed: it can't commit, and nothing more runs. */
  #failed = false;

  constructor(path: string, owner: string) {
    this.#db = new DatabaseSync(path);
    // Every throw after the open closes the handle (🌿's nit C on #163, frond-ear#164): an
    // unreachable one keeps its fd until GC.
    try {
      this.#init(owner);
    } catch (error) {
      try {
        this.#db.close();
      } catch {
        // Not open after all: nothing to release.
      }
      throw error;
    }
  }

  /** Make the tables, then claim the file for `owner` or refuse it. */
  #init(owner: string): void {
    this.#db.exec(`PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS subjects (
        id INTEGER PRIMARY KEY, ear TEXT NOT NULL, station TEXT NOT NULL, stream TEXT NOT NULL,
        key TEXT, tracked_since INTEGER NOT NULL, dropped INTEGER NOT NULL,
        dropped_through INTEGER, UNIQUE (ear, station, stream));
      CREATE TABLE IF NOT EXISTS intervals (
        id INTEGER PRIMARY KEY, subject INTEGER NOT NULL, boot INTEGER NOT NULL, run TEXT,
        conn INTEGER NOT NULL, policy INTEGER NOT NULL, key TEXT, from_at INTEGER NOT NULL,
        from_mono REAL NOT NULL, trimmed INTEGER NOT NULL, through_at INTEGER NOT NULL,
        through_mono REAL NOT NULL, through_rec_seq INTEGER NOT NULL, closed_at INTEGER,
        reason TEXT);`);
    const held = this.#db
      .prepare("SELECT v FROM meta WHERE k = 'owner'")
      .get() as { v: string } | undefined;
    if (held === undefined) {
      const used =
        (
          this.#db.prepare("SELECT COUNT(*) AS n FROM meta").get() as {
            n: number;
          }
        ).n > 0 ||
        (
          this.#db.prepare("SELECT COUNT(*) AS n FROM subjects").get() as {
            n: number;
          }
        ).n > 0 ||
        (
          this.#db.prepare("SELECT COUNT(*) AS n FROM intervals").get() as {
            n: number;
          }
        ).n > 0;
      if (used) {
        throw new CoverageOwnerError(
          "coverage.db has rows but no owner (written before owners): refusing to claim it",
        );
      }
      this.#db
        .prepare("INSERT INTO meta (k, v) VALUES ('owner', ?)")
        .run(owner);
    } else if (held.v !== owner) {
      throw new CoverageOwnerError(
        "coverage.db belongs to another daemon (another database or endpoint): refusing to open it",
      );
    }
  }

  /**
   * Bump the boot counter and read everything back, in one transaction: if any of it fails,
   * the file is as it was (frond-ear#162).
   */
  restore(signals = false): CoverageSnapshot {
    let snap: CoverageSnapshot | undefined;
    this.atomic(() => {
      snap = this.#read(signals);
    });
    return snap!;
  }

  #read(signals: boolean): CoverageSnapshot {
    const row = this.#db
      .prepare("SELECT v FROM meta WHERE k = 'boot'")
      .get() as { v: string } | undefined;
    // Read and check everything before the boot is taken (🌿's P3 on #163): a stored account
    // this can't read is a restore failure, rolled back, never a start that throws after it.
    // The boot is always written as plain digits; anything else (`""`, which Number reads as
    // 0, a sign, a space, an exponent) is not one read back (🌿 on #163, frond-ear#164).
    const notCount = () =>
      new CoverageRestoreError(
        "boot_not_count",
        "coverage.db: the stored boot is not a count",
      );
    if (row !== undefined && !/^\d+$/u.test(row.v)) throw notCount();
    const held = row === undefined ? 0 : Number(row.v);
    if (!Number.isSafeInteger(held)) throw notCount();
    // No boot with rows present: the boot those rows were made under is unknown, so taking
    // boot 1 again could repeat one.
    if (
      row === undefined &&
      (
        this.#db
          .prepare(
            "SELECT EXISTS (SELECT 1 FROM subjects) OR EXISTS (SELECT 1 FROM intervals) AS n",
          )
          .get() as { n: number }
      ).n !== 0
    )
      throw new CoverageRestoreError(
        "rows_without_boot",
        "coverage.db: rows are stored with no boot",
      );
    const counters = readCounts(
      (
        this.#db.prepare("SELECT v FROM meta WHERE k = 'counters'").get() as
          | { v: string }
          | undefined
      )?.v,
      "counters",
    );
    // Every row is checked before any is used (frond-ear#164): one bad row refuses all.
    const subjectRows = this.#db
      .prepare("SELECT * FROM subjects ORDER BY id")
      .all() as Array<Record<string, unknown>>;
    checkRows(subjectRows, SUBJECT_ROW, "subject_row_invalid", "subjects");
    const intervalRows = this.#db
      .prepare("SELECT * FROM intervals ORDER BY id")
      .all() as Array<Record<string, unknown>>;
    checkRows(intervalRows, INTERVAL_ROW, "interval_row_invalid", "intervals");
    const subjectIds = new Set(subjectRows.map((r) => r.id));
    for (const r of intervalRows) {
      if (intervalFaults(r, held, subjectIds).length > 0)
        throw new CoverageRestoreError(
          "interval_row_invalid",
          "coverage.db: a stored intervals row is not valid",
        );
    }
    const subjects = subjectRows.map((r) => ({
      id: Number(r.id),
      ear: String(r.ear),
      station: String(r.station),
      stream: String(r.stream),
      key: r.key === null ? null : String(r.key),
      trackedSince: Number(r.tracked_since),
      dropped: Number(r.dropped),
      droppedThrough:
        r.dropped_through === null ? null : Number(r.dropped_through),
    }));
    const intervals = intervalRows.map((r) => ({
      id: Number(r.id),
      subject: Number(r.subject),
      boot: Number(r.boot),
      run: r.run === null ? null : String(r.run),
      conn: Number(r.conn),
      policy: Number(r.policy),
      key: r.key === null ? null : String(r.key),
      fromAt: Number(r.from_at),
      fromMono: Number(r.from_mono),
      trimmed: Number(r.trimmed) === 1,
      throughAt: Number(r.through_at),
      throughMono: Number(r.through_mono),
      throughRecSeq: Number(r.through_rec_seq),
      closedAt: r.closed_at === null ? null : Number(r.closed_at),
      reason:
        r.reason === null || !REASON_SET.has(String(r.reason))
          ? r.reason === null
            ? null
            : "recorder_invariant"
          : (String(r.reason) as CloseReason),
    }));
    // Signal accounting's rows are read in the same transaction, before the boot is taken:
    // a file whose signals can't be read is as unread as one whose intervals can't.
    let signalSnap: SignalSnapshot | undefined;
    if (signals) {
      this.signalTables();
      signalSnap = this.readSignals();
    }
    const boot = held + 1;
    this.#db
      .prepare("INSERT OR REPLACE INTO meta (k, v) VALUES ('boot', ?)")
      .run(String(boot));
    return {
      boot,
      counters,
      subjects,
      intervals,
      ...(signalSnap ? { signals: signalSnap } : {}),
    };
  }

  saveSubject(s: Omit<Subject, "open" | "closed" | "bytes">): void {
    this.atomic(() =>
      this.#db
        .prepare(
          `INSERT INTO subjects (id, ear, station, stream, key, tracked_since, dropped, dropped_through)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET key = excluded.key, dropped = excluded.dropped,
           dropped_through = excluded.dropped_through`,
        )
        .run(
          s.id,
          s.ear,
          s.station,
          s.stream,
          s.key,
          s.trackedSince,
          s.dropped,
          s.droppedThrough,
        ),
    );
  }

  deleteSubject(id: number): void {
    this.atomic(() =>
      this.#db.prepare("DELETE FROM subjects WHERE id = ?").run(id),
    );
  }

  saveIntervals(rows: readonly Interval[]): void {
    const put = this.#db.prepare(
      `INSERT OR REPLACE INTO intervals (id, subject, boot, run, conn, policy, key, from_at,
         from_mono, trimmed, through_at, through_mono, through_rec_seq, closed_at, reason)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.atomic(() => {
      for (const i of rows) {
        put.run(
          i.id,
          i.subject,
          i.boot,
          i.run,
          i.conn,
          i.policy,
          i.key,
          i.fromAt,
          i.fromMono,
          i.trimmed ? 1 : 0,
          i.throughAt,
          i.throughMono,
          i.throughRecSeq,
          i.closedAt,
          i.reason,
        );
      }
    });
  }

  /** Replace every subject and interval row with these, in one transaction. */
  replaceAll(
    subjects: ReadonlyArray<Omit<Subject, "open" | "closed" | "bytes">>,
    intervals: readonly Interval[],
  ): void {
    this.atomic(() => {
      this.#db.exec("DELETE FROM intervals; DELETE FROM subjects;");
      const sub = this.#db.prepare(
        `INSERT INTO subjects (id, ear, station, stream, key, tracked_since, dropped, dropped_through)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const s of subjects)
        sub.run(
          s.id,
          s.ear,
          s.station,
          s.stream,
          s.key,
          s.trackedSince,
          s.dropped,
          s.droppedThrough,
        );
      const put = this.#db.prepare(
        `INSERT INTO intervals (id, subject, boot, run, conn, policy, key, from_at, from_mono,
           trimmed, through_at, through_mono, through_rec_seq, closed_at, reason)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const i of intervals)
        put.run(
          i.id,
          i.subject,
          i.boot,
          i.run,
          i.conn,
          i.policy,
          i.key,
          i.fromAt,
          i.fromMono,
          i.trimmed ? 1 : 0,
          i.throughAt,
          i.throughMono,
          i.throughRecSeq,
          i.closedAt,
          i.reason,
        );
    });
  }

  deleteIntervals(ids: readonly number[]): void {
    this.atomic(() => {
      const del = this.#db.prepare("DELETE FROM intervals WHERE id = ?");
      for (const id of ids) del.run(id);
    });
  }

  saveCounters(counters: Record<string, number>): void {
    this.atomic(() =>
      this.#db
        .prepare("INSERT OR REPLACE INTO meta (k, v) VALUES ('counters', ?)")
        .run(JSON.stringify(counters)),
    );
  }

  /**
   * Run `fn`'s writes as one transaction: all of them land, or none (a nested call is a
   * savepoint). The recorder writes every change with the counters as they stand (#162).
   *
   * Every write method runs through here, so a failed write marks the transaction failed
   * even when a callback catches the error and goes on (🌫 on #163, frond-ear#164). Each call
   * checks after its callback, and refuses to commit or release: an outer call rolls all of
   * it back, and a write after a RAISE(ROLLBACK) or an I/O error ended the transaction (its
   * SAVEPOINT a new transaction of its own) is rolled back with its savepoint, never left to
   * autocommit.
   */
  atomic(fn: () => void): void {
    const outer = this.#depth === 0;
    this.#db.exec(outer ? "BEGIN" : "SAVEPOINT coverage_write");
    if (outer) this.#failed = false;
    this.#depth += 1;
    try {
      fn();
      if (this.#failed || !this.#db.isTransaction)
        throw new Error(
          "coverage.db: a write in this transaction failed and was caught; refusing to commit",
        );
      this.#db.exec(outer ? "COMMIT" : "RELEASE coverage_write");
    } catch (error) {
      this.#failed = true;
      // A RAISE(ROLLBACK) or a failed I/O may have ended the transaction already.
      if (this.#db.isTransaction) {
        if (outer) this.#db.exec("ROLLBACK");
        else {
          this.#db.exec("ROLLBACK TO coverage_write");
          this.#db.exec("RELEASE coverage_write");
        }
      }
      throw error;
    } finally {
      this.#depth -= 1;
    }
  }

  // ---- signal accounting (slice 2): its own tables, made only when it is on

  signalTables(): void {
    this.#db.exec(`CREATE TABLE IF NOT EXISTS signal_subjects (
        subject INTEGER PRIMARY KEY, next_adm INTEGER NOT NULL, overrun_until INTEGER,
        overrun_reason TEXT, log_dropped INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS signal_windows (
        interval INTEGER PRIMARY KEY, subject INTEGER NOT NULL, adm_base INTEGER NOT NULL,
        state TEXT NOT NULL, reason TEXT, novel INTEGER NOT NULL, repeats INTEGER NOT NULL,
        seeded INTEGER NOT NULL, late INTEGER NOT NULL, expired INTEGER NOT NULL,
        last_novel_at INTEGER, adm_from INTEGER, adm_through INTEGER, hi_epoch INTEGER,
        hi_seq TEXT);
      CREATE TABLE IF NOT EXISTS signal_rows (
        subject INTEGER NOT NULL, adm INTEGER NOT NULL, win INTEGER NOT NULL,
        observed_at INTEGER NOT NULL, rec_seq INTEGER, epoch INTEGER NOT NULL, seq TEXT NOT NULL,
        origin TEXT NOT NULL, late INTEGER NOT NULL, expired INTEGER NOT NULL,
        local_expiry_at INTEGER NOT NULL, PRIMARY KEY (subject, adm));
      CREATE TABLE IF NOT EXISTS signal_dedup (
        subject INTEGER NOT NULL, id TEXT NOT NULL, until INTEGER NOT NULL,
        PRIMARY KEY (subject, id));`);
  }

  readSignals(): SignalSnapshot {
    const all = (sql: string) =>
      this.#db.prepare(sql).all() as Array<Record<string, unknown>>;
    for (const [table, rule] of Object.entries(SIGNAL_ROWS))
      checkRows(
        all(`SELECT * FROM ${table}`),
        rule,
        "signal_row_invalid",
        table,
      );
    const num = (v: unknown) => (v === null ? null : Number(v));
    const counters = this.#db
      .prepare("SELECT v FROM meta WHERE k = 'signal_counters'")
      .get() as { v: string } | undefined;
    const parsed = readCounts(counters?.v, "signal_counters");
    const reasons = new Set([
      "dedup_overrun",
      "arrival_unaccounted",
      "key_unbound",
      "limits_reduced",
    ]);
    return {
      counters: parsed,
      subjects: all("SELECT * FROM signal_subjects ORDER BY subject").map(
        (r) => ({
          subject: Number(r.subject),
          nextAdm: Number(r.next_adm),
          overrunUntil: num(r.overrun_until),
          // A stored word this can't read is the stricter reading: an overrun.
          overrunReason:
            r.overrun_reason === null || r.overrun_reason === undefined
              ? null
              : r.overrun_reason === "limits_reduced"
                ? "limits_reduced"
                : "dedup_overrun",
          logDropped: Number(r.log_dropped),
        }),
      ),
      windows: all("SELECT * FROM signal_windows ORDER BY interval").map(
        (r): SignalWindow => {
          const reason =
            r.reason === null
              ? null
              : reasons.has(String(r.reason))
                ? (String(r.reason) as SignalWindow["reason"])
                : "dedup_overrun";
          return {
            interval: Number(r.interval),
            subject: Number(r.subject),
            admBase: Number(r.adm_base),
            // A stored word this can't read is unknown, never evidence.
            state:
              r.state === "evidence" && reason === null
                ? "evidence"
                : "unknown",
            reason:
              r.state === "evidence" && reason === null
                ? null
                : (reason ?? "dedup_overrun"),
            novel: Number(r.novel),
            repeats: Number(r.repeats),
            seeded: Number(r.seeded),
            late: Number(r.late),
            expired: Number(r.expired),
            lastNovelAt: num(r.last_novel_at),
            admFrom: num(r.adm_from),
            admThrough: num(r.adm_through),
            hiEpoch: num(r.hi_epoch),
            hiSeq: r.hi_seq === null ? null : String(r.hi_seq),
          };
        },
      ),
      rows: all("SELECT * FROM signal_rows ORDER BY subject, adm").map((r) => ({
        subject: Number(r.subject),
        adm: Number(r.adm),
        window: Number(r.win),
        at: Number(r.observed_at),
        recSeq: num(r.rec_seq),
        epoch: Number(r.epoch),
        seq: String(r.seq),
        origin:
          r.origin === "snapshot" || r.origin === "resurfaced"
            ? r.origin
            : "live",
        late: Number(r.late) === 1,
        expired: Number(r.expired) === 1,
        localExpiryAt: Number(r.local_expiry_at),
      })),
      dedup: all("SELECT * FROM signal_dedup ORDER BY subject, id").map(
        (r) => ({
          subject: Number(r.subject),
          id: String(r.id),
          until: Number(r.until),
        }),
      ),
    };
  }

  /** One delta, deletions first, in one transaction (a savepoint inside a caller's). */
  writeSignals(d: SignalDelta): void {
    this.atomic(() => {
      const run = (sql: string, ...args: Array<string | number | null>) =>
        this.#db.prepare(sql).run(...args);
      for (const id of d.subjectsGone) {
        run("DELETE FROM signal_subjects WHERE subject = ?", id);
        run("DELETE FROM signal_windows WHERE subject = ?", id);
        run("DELETE FROM signal_rows WHERE subject = ?", id);
        run("DELETE FROM signal_dedup WHERE subject = ?", id);
      }
      for (const w of d.windowsGone) {
        run("DELETE FROM signal_windows WHERE interval = ?", w);
        run("DELETE FROM signal_rows WHERE win = ?", w);
      }
      for (const [subject, adm] of d.rowsGone)
        run(
          "DELETE FROM signal_rows WHERE subject = ? AND adm = ?",
          subject,
          adm,
        );
      for (const [subject, id] of d.dedupGone)
        run(
          "DELETE FROM signal_dedup WHERE subject = ? AND id = ?",
          subject,
          id,
        );
      this.#putSignals(d);
    });
  }

  /** Replace every signal row with exactly these (the recovering write). */
  replaceSignals(snap: SignalSnapshot): void {
    this.atomic(() => {
      this.#db.exec(`DELETE FROM signal_subjects; DELETE FROM signal_windows;
        DELETE FROM signal_rows; DELETE FROM signal_dedup;`);
      this.#putSignals(snap);
    });
  }

  #putSignals(d: Omit<SignalSnapshot, never>): void {
    const sub = this.#db.prepare(
      "INSERT OR REPLACE INTO signal_subjects (subject, next_adm, overrun_until, overrun_reason, log_dropped) VALUES (?, ?, ?, ?, ?)",
    );
    for (const m of d.subjects)
      sub.run(
        m.subject,
        m.nextAdm,
        m.overrunUntil,
        m.overrunReason,
        m.logDropped,
      );
    const win = this.#db.prepare(
      `INSERT OR REPLACE INTO signal_windows (interval, subject, adm_base, state, reason, novel,
         repeats, seeded, late, expired, last_novel_at, adm_from, adm_through, hi_epoch, hi_seq)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const w of d.windows)
      win.run(
        w.interval,
        w.subject,
        w.admBase,
        w.state,
        w.reason,
        w.novel,
        w.repeats,
        w.seeded,
        w.late,
        w.expired,
        w.lastNovelAt,
        w.admFrom,
        w.admThrough,
        w.hiEpoch,
        w.hiSeq,
      );
    const row = this.#db.prepare(
      `INSERT OR REPLACE INTO signal_rows (subject, adm, win, observed_at, rec_seq, epoch, seq,
         origin, late, expired, local_expiry_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const r of d.rows)
      row.run(
        r.subject,
        r.adm,
        r.window,
        r.at,
        r.recSeq,
        r.epoch,
        r.seq,
        r.origin,
        r.late ? 1 : 0,
        r.expired ? 1 : 0,
        r.localExpiryAt,
      );
    const id = this.#db.prepare(
      "INSERT OR REPLACE INTO signal_dedup (subject, id, until) VALUES (?, ?, ?)",
    );
    for (const x of d.dedup) id.run(x.subject, x.id, x.until);
    this.#db
      .prepare(
        "INSERT OR REPLACE INTO meta (k, v) VALUES ('signal_counters', ?)",
      )
      .run(JSON.stringify(d.counters));
  }

  close(): void {
    this.#db.close();
  }
}

export interface CoverageRecorderOptions {
  store: CoverageStore;
  contract: CoverageContract;
  /** Every configured ear (an ear with no tune has no subjects). */
  ears: readonly string[];
  bounds?: Partial<CoverageBounds>;
  /** Signal accounting, the admission cursor (slice 2, `canticle.coverage.signals`): off by default. */
  signals?: boolean;
  signalBounds?: Partial<SignalBounds>;
  /**
   * A station or stream name the export must not print (the daemon passes house-export's
   * identity check): its subject is left out of the view and counted as withheld.
   */
  withhold?: (name: string) => boolean;
  /**
   * Where a restore failure is told, once per failure episode (frond-ear#164): a fixed
   * reason, never the file's content.
   */
  logger?: Pick<StructuredLogger, "log">;
  /** The recorder's own monotonic clock, to judge a step's lag. */
  monotonic?: () => number;
  now?: () => number;
  timers?: {
    setTimeout(callback: () => void, ms: number): unknown;
    clearTimeout(handle: unknown): void;
  };
}

/**
 * An arrival that found no window open, held to the end of its step: a live one's kind, or a
 * refusal (any origin) that a window this step opens must take.
 */
interface Deferred {
  subject: Subject;
  a: CoverageArrival;
  d: Deferral;
}

interface View {
  id: number;
  ear: string;
  subject: string | null;
  T: number | null;
  capturedAt: number;
  mono: number;
  /** What a later page must still find, or it is refused (generation_changed). */
  generation: string;
  digest: string;
  head: Record<string, unknown>;
  rows: Array<Record<string, unknown>>;
}

export type CoverageExportResult =
  | { ok: true; doc: Record<string, unknown> }
  | { ok: false; reason: string; text: string };

const iso = (ms: number) => new Date(ms).toISOString();
const short = (text: string, n: number) =>
  createHash("sha256").update(text, "utf8").digest("hex").slice(0, n);

export class CoverageRecorder implements CoverageHooks {
  readonly bounds: CoverageBounds;
  readonly #store: CoverageStore;
  readonly #contract: CoverageContract;
  readonly #ears: readonly string[];
  readonly #mono: () => number;
  readonly #now: () => number;
  readonly #timers: NonNullable<CoverageRecorderOptions["timers"]>;
  readonly #withhold: (name: string) => boolean;
  readonly #logger: Pick<StructuredLogger, "log"> | undefined;
  /** A restore failure has been logged and no restore has worked since. */
  #restoreFailLogged = false;
  #timer: unknown;
  #boot = 0;
  /**
   * This daemon start's own tag: 128 bits from the crypto RNG, never stored. Every cursor, an
   * export view's and a signal window's, carries it, and one with another start's tag is
   * refused whatever else matches: a file moved aside starts a fresh history at boot 1, and
   * its view numbers, rows, window ids, run, connection and policy can all repeat the moved
   * file's (frond-ear#167). Two starts share a tag only by a 128-bit collision.
   */
  readonly #start = startTag(randomBytes(16));
  readonly #subjects = new Map<string, Subject>();
  #nextSubject = 1;
  #nextInterval = 1;
  /** Per ear: the applied tune and its version (bumped on every change, this boot). */
  readonly #tune = new Map<string, { patterns: string[]; version: number }>();
  #last: { seq: number; at: number; mono: number } | undefined;
  #generation: { run: string | null; conn: number } | null = null;
  #durable = true;
  /** The file's history has been read (and this start's boot taken from it). */
  #restored = false;
  /**
   * Set by every break of the whole transport the recorder can't rule out (and at start):
   * nothing opens until a step brings a fresh baseline with no such break in it.
   */
  #needsBaseline = true;
  #rows = 0;
  #bytes = 0;
  /** Counters over this database's life: breaks by reason, refusals, drops. */
  readonly #counters: Record<string, number> = {};
  /** Distinct subjects refused a slot (bounded memo; past it each refusal counts). */
  readonly #refused = new Set<string>();
  readonly #views = new Map<number, View>();
  #nextView = 1;
  /** Signal accounting (slice 2), when on. */
  readonly #sig: SignalLedger | undefined;

  constructor(options: CoverageRecorderOptions) {
    this.bounds = { ...DEFAULT_COVERAGE_BOUNDS, ...options.bounds };
    this.#store = options.store;
    this.#contract = options.contract;
    this.#ears = [...options.ears];
    this.#mono = options.monotonic ?? (() => performance.now());
    this.#now = options.now ?? Date.now;
    this.#timers = options.timers ?? {
      setTimeout: (cb: () => void, ms: number) => {
        const t = setTimeout(cb, ms);
        t.unref();
        return t;
      },
      clearTimeout: (h: unknown) => clearTimeout(h as NodeJS.Timeout),
    };
    this.#withhold = options.withhold ?? (() => false);
    this.#logger = options.logger;
    this.#sig =
      options.signals === true
        ? new SignalLedger({
            ...DEFAULT_SIGNAL_BOUNDS,
            ...options.signalBounds,
          })
        : undefined;
    this.#restore();
  }

  get signals(): boolean {
    return this.#sig !== undefined;
  }

  get boot(): number {
    return this.#boot;
  }

  get durable(): boolean {
    return this.#durable;
  }

  /** Checkpoint `through` every `checkpointMs`. A late timer only writes; it extends nothing. */
  start(): void {
    const tick = () => {
      this.checkpoint();
      this.#timer = this.#timers.setTimeout(tick, this.bounds.checkpointMs);
    };
    this.#timer = this.#timers.setTimeout(tick, this.bounds.checkpointMs);
  }

  /** A clean end: the source's stop step has closed what was open; write it all. */
  close(): void {
    if (this.#timer !== undefined) this.#timers.clearTimeout(this.#timer);
    this.#timer = undefined;
    this.checkpoint();
    this.#store.close();
  }

  /**
   * Read the file's history and take the next boot. If that fails, the file is unread:
   * nothing is written at all, so nothing can replace history this start never read, and
   * nothing opens, so nothing is made under a boot not read from the file (frond-ear#162,
   * 🌫 on #161). Each checkpoint tries again, and the first that reads the file goes on as
   * the recovery of any failed write does: memory, now the file's history, is written back.
   */
  #restore(): boolean {
    let snap: CoverageSnapshot;
    let signals: SignalSnapshot | undefined;
    try {
      // Signal accounting's own rows are read in the same transaction, before the boot.
      snap = this.#store.restore(this.#sig !== undefined);
      signals = snap.signals;
    } catch (error) {
      if (this.#durable) {
        this.#durable = false;
        this.#count("durability_failed");
      }
      if (!this.#restoreFailLogged) {
        // Once per failure episode, with a fixed reason: an error's own message can quote the
        // file (a parse error, a trigger's text), so it is never logged.
        this.#restoreFailLogged = true;
        const errstr = (error as { errstr?: unknown } | null)?.errstr;
        this.#logger?.log("error", "canticle.coverage_restore_failed", {
          reason:
            error instanceof CoverageRestoreError
              ? error.reason
              : "store_error",
          // SQLite's fixed text for the result code (sqlite3_errstr), never its message.
          ...(typeof errstr === "string" &&
          !(error instanceof CoverageRestoreError)
            ? { sqlite: errstr }
            : {}),
        });
      }
      return false;
    }
    if (this.#restoreFailLogged) {
      this.#restoreFailLogged = false;
      this.#logger?.log("info", "canticle.coverage_restored", {});
    }
    // While the file was unread nothing opened, so memory holds only subject markers (from
    // a tune or an admission) and counts: the markers are tracked again below, after the
    // file's own subjects, as a tune at a normal start would be; the counts are added.
    const held = [...this.#subjects.values()];
    this.#subjects.clear();
    this.#rows = 0;
    this.#bytes = 0;
    this.#nextSubject = 1;
    this.#nextInterval = 1;
    this.#boot = snap.boot;
    for (const [k, v] of Object.entries(snap.counters))
      this.#counters[k] = (this.#counters[k] ?? 0) + v;
    const byId = new Map<number, Subject>();
    for (const s of snap.subjects) {
      const subject: Subject = { ...s, open: null, closed: [], bytes: 0 };
      subject.bytes = this.#subjectBytes(subject);
      byId.set(s.id, subject);
      this.#subjects.set(this.#subjectKey(s.ear, s.station, s.stream), subject);
      this.#nextSubject = Math.max(this.#nextSubject, s.id + 1);
    }
    const closedNow: Interval[] = [];
    for (const row of snap.intervals) {
      this.#nextInterval = Math.max(this.#nextInterval, row.id + 1);
      const subject = byId.get(row.subject);
      if (subject === undefined) continue;
      const interval: Interval = { ...row, bytes: 0, dirty: false };
      if (interval.closedAt === null) {
        // Left open by an abrupt end: closed no later than its last durable `through`,
        // and nothing after that is claimed.
        interval.closedAt = interval.throughAt;
        interval.reason = "daemon_restart";
        closedNow.push(interval);
        this.#count("break_daemon_restart");
      }
      interval.bytes = this.#intervalBytes(interval);
      subject.closed.push(interval);
    }
    if (this.#sig !== undefined && signals !== undefined) {
      // Each window ends where its interval's durable record does: nothing past it is claimed.
      // What the ledger held while the file was unread (no window opened then) gives way to
      // the file's, its counts added.
      const cuts = new Map<number, number>();
      for (const subject of byId.values()) {
        for (const i of subject.closed) cuts.set(i.id, i.closedAt!);
      }
      this.#sig.clear();
      this.#sig.restore(
        signals,
        new Set(byId.keys()),
        cuts,
        new Set(
          [...byId.values()].filter((s) => s.key === null).map((s) => s.id),
        ),
      );
    }
    for (const subject of byId.values()) {
      subject.closed.sort((a, b) => a.closedAt! - b.closedAt! || a.id - b.id);
      this.#rows += 1 + subject.closed.length;
      this.#bytes += subject.bytes;
      for (const i of subject.closed) this.#bytes += i.bytes;
    }
    // Read and applied: from here on writes are of history this start has read.
    this.#restored = true;
    this.#persist(() => this.#store.saveIntervals(closedNow), "all", true);
    // Those closures grew their rows (a closed row is longer than the open one), and the
    // bounds may be smaller than the ones the file was written under: hold them before
    // anything is exported (🌫 on #156). Nothing is open now, so only closed rows give way,
    // each written as it goes; then the counters, so the file agrees at once.
    for (const subject of byId.values()) {
      while (subject.closed.length > this.bounds.perSubject)
        this.#dropOldest(subject);
    }
    this.#holdBound(this.#now());
    for (const h of held) {
      const subject = this.#ensure(h.ear, h.station, h.stream, h.trackedSince);
      if (subject === undefined || h.key === null || subject.key === h.key)
        continue;
      if (subject.key !== null) this.#count("break_subject_rebound");
      subject.key = h.key;
      this.#resizeSubject(subject);
      this.#write(() => this.#store.saveSubject(subject));
    }
    // The counters ride with every write; this one lands them when nothing else was written.
    this.#persist(() => {}, "all", true);
    return true;
  }

  // ---- the hook

  step(step: CoverageStep): void {
    try {
      this.#step(step);
    } catch {
      this.#count("recorder_invariant");
      this.#closeAll("recorder_invariant", step.at);
    }
  }

  #step(s: CoverageStep): void {
    let all: CloseReason | undefined;
    const last = this.#last;
    if (last === undefined) {
      if (s.seq !== 1) all = "recorder_gap";
    } else if (s.seq <= last.seq || s.mono < last.mono) {
      all = "recorder_invariant";
    } else if (s.seq !== last.seq + 1) {
      all = "recorder_gap";
    } else if (s.at < last.at) {
      // Any backwards wall step, under the skew tolerance too, would let `through` fall
      // before `from` (🌫 F2 on #152): close, never carry a reversed range.
      all = "clock_jump";
    } else if (
      Math.abs(s.at - last.at - (s.mono - last.mono)) > this.bounds.clockSkewMs
    ) {
      all = "clock_jump";
    }
    if (all === undefined && this.#mono() - s.mono > this.bounds.maxLagMs)
      all = "recorder_gap";
    if (last === undefined || s.seq > last.seq)
      this.#last = { seq: s.seq, at: s.at, mono: s.mono };
    const broken = new Set<Subject>();
    const close = (subject: Subject, reason: CloseReason) => {
      broken.add(subject);
      this.#close(subject, reason, s.at);
    };
    let transport = false;
    if (all !== undefined) {
      this.#count(`break_${all}`);
      if (!NO_BASELINE_NEEDED.has(all)) transport = true;
      for (const subject of this.#subjects.values()) close(subject, all);
    }
    if (s.tune !== undefined) this.#applyTune(s.tune, s.at, close);
    for (const a of s.admissions) this.#admit(a, s.at, close);
    if (s.admissions.length > 0) this.#holdBound(s.at);
    // Arrivals in their place among the breaks: one after a break is not the old window's.
    const arrivals =
      this.#sig === undefined ? [] : this.#checkedArrivals(s.arrivals);
    const deferred: Deferred[] = [];
    let next = 0;
    const arriveBefore = (k: number) => {
      while (next < arrivals.length && arrivals[next]!.after <= k)
        this.#arrive(arrivals[next++]!, s, deferred);
    };
    for (const [k, b] of s.breaks.entries()) {
      arriveBefore(k);
      const reason: CloseReason = REASON_SET.has(b.reason)
        ? b.reason
        : "unclassified_event";
      this.#count(`break_${reason}`);
      // A break the source ordered before this step's baseline is what that baseline covers.
      if (
        b.station === undefined &&
        b.prior !== true &&
        !NO_BASELINE_NEEDED.has(reason)
      )
        transport = true;
      for (const subject of this.#subjects.values()) {
        if (
          b.station === undefined ||
          (subject.station === b.station && subject.stream === b.stream)
        ) {
          // A prior break is what this step's baseline covers: no bar on reopening here.
          if (b.prior === true) this.#close(subject, reason, s.at);
          else close(subject, reason);
        }
      }
    }
    arriveBefore(Infinity);
    const verdict = conditionVerdict(s.condition);
    const generation = { run: s.condition.run, conn: s.condition.conn };
    for (const subject of this.#subjects.values()) {
      const open = subject.open;
      if (open === null) continue;
      if (!verdict.ok) close(subject, verdict.reason);
      else if (!this.#tuned(subject)) close(subject, "untuned");
      else if (open.conn !== generation.conn)
        close(subject, "connection_changed");
      else if (open.run !== generation.run) close(subject, "run_changed");
    }
    // Every new connection or run passes through one of these (awaiting_landing at least).
    if (!verdict.ok && NEEDS_BASELINE.has(verdict.reason)) transport = true;
    if (transport) this.#needsBaseline = true;
    else if (s.baseline === true) this.#needsBaseline = false;
    // The transport as observed, healthy or not: a cursor from before a move is refused at
    // once, not when the new connection is healthy (🌫 F3 on #152).
    this.#generation = generation;
    if (
      s.progress === undefined ||
      !verdict.ok ||
      all !== undefined ||
      this.#needsBaseline ||
      // Unread implies not durable; checked as well, so the rule doesn't rest on that alone.
      !this.#durable ||
      !this.#restored
    ) {
      this.#settle(deferred, new Set(), new Set(), s);
      return;
    }
    const opened: Interval[] = [];
    /** Open intervals whose `through` this step moved: the windows that certify it. */
    const extended = new Set<Interval>();
    for (const subject of this.#subjects.values()) {
      if (broken.has(subject) || !this.#tuned(subject)) continue;
      const open = subject.open;
      if (open !== null) {
        open.throughAt = s.at;
        open.throughMono = s.mono;
        open.throughRecSeq = s.progress.recSeq;
        open.dirty = true;
        extended.add(open);
        continue;
      }
      const interval: Interval = {
        id: this.#nextInterval++,
        subject: subject.id,
        boot: this.#boot,
        run: generation.run,
        conn: generation.conn,
        policy: this.#tune.get(subject.ear)?.version ?? 0,
        key: subject.key,
        fromAt: s.at,
        fromMono: s.mono,
        trimmed: false,
        throughAt: s.at,
        throughMono: s.mono,
        throughRecSeq: s.progress.recSeq,
        closedAt: null,
        reason: null,
        bytes: 0,
        dirty: false,
      };
      interval.bytes = this.#intervalBytes(interval);
      // Room first: this subject's oldest closed row, then the oldest anywhere. With no
      // room left, it doesn't open (and says so), rather than run past a bound.
      while (
        subject.closed.length > 0 &&
        subject.closed.length + 1 > this.bounds.perSubject
      )
        this.#dropOldest(subject);
      if (
        subject.closed.length + 1 > this.bounds.perSubject ||
        !this.#makeRoom(1, interval.bytes)
      ) {
        this.#count("not_opened_bound");
        continue;
      }
      // A write that failed while making room closed everything: nothing opens until a
      // write works (and what this step opened before it was closed with the rest).
      if (!this.#durable) break;
      subject.open = interval;
      this.#rows += 1;
      this.#bytes += interval.bytes;
      opened.push(interval);
      this.#sig?.openWindow(subject.id, interval.id, s.at);
    }
    this.#settle(deferred, extended, new Set(opened), s);
    if (opened.length > 0)
      this.#persist(
        () => this.#store.saveIntervals(opened),
        opened.map((i) => i.subject),
      );
  }

  /** Only arrivals the consumer made, in their order; anything else is a recorder fault. */
  #checkedArrivals(
    arrivals: readonly CoverageArrival[] | undefined,
  ): CoverageArrival[] {
    const out: CoverageArrival[] = [];
    let after = 0;
    for (const a of arrivals ?? []) {
      if (!CoverageArrival.is(a) || a.after < after)
        throw new Error("coverage: an arrival out of order or not an arrival");
      after = a.after;
      out.push(a);
    }
    return out;
  }

  /** One arrival, for every ear whose applied tune takes it and that tracks its subject. */
  #arrive(a: CoverageArrival, s: CoverageStep, deferred: Deferred[]): void {
    const sig = this.#sig!;
    for (const ear of this.#ears) {
      const tune = this.#tune.get(ear);
      if (tune === undefined || !tunes(tune.patterns, a.station, a.stream))
        continue;
      const subject = this.#subjects.get(
        this.#subjectKey(ear, a.station, a.stream),
      );
      if (subject === undefined) {
        sig.count("not_tracked");
        continue;
      }
      deferred.push({
        subject,
        a,
        d: sig.arrive(subject.id, subject.key, a, s.at),
      });
    }
  }

  /**
   * The step's arrivals, at its end (🪨 and 🌫 on #165): a window holds only arrivals of steps it
   * certifies, so every row it holds is at or before its `through`. An arrival goes to its
   * subject's window only when this step moved that window's `through` to itself: extended (any
   * kind, or a refusal, which makes it unknown), or opened by this step (a live arrival or a
   * refusal of any origin; a snapshot or resurfaced copy there is the baseline). An arrival in
   * a step that broke or closed its subject's interval, or with none open, is no window's: still
   * counted (`unattributed`) and still held in the dedup set, never silently omitted. Moving
   * `through` to cover it instead would certify a step that certified nothing.
   */
  #settle(
    deferred: readonly Deferred[],
    extended: ReadonlySet<Interval>,
    opened: ReadonlySet<Interval>,
    s: CoverageStep,
  ): void {
    const sig = this.#sig;
    if (sig === undefined) return;
    for (const d of deferred) {
      const open = d.subject.open;
      const take =
        open !== null &&
        (extended.has(open) ||
          (opened.has(open) && ("refused" in d.d || d.d.origin === "live")));
      if (take)
        sig.attribute(open.id, d.a, d.d, s.at, s.progress?.recSeq ?? null);
      else sig.count("unattributed");
    }
  }

  #tuned(subject: Subject): boolean {
    const tune = this.#tune.get(subject.ear);
    return (
      tune !== undefined &&
      tunes(tune.patterns, subject.station, subject.stream)
    );
  }

  #applyTune(
    tune: Record<string, readonly string[]>,
    at: number,
    close: (subject: Subject, reason: CloseReason) => void,
  ): void {
    for (const ear of this.#ears) {
      const patterns = [...new Set(tune[ear] ?? [])].sort();
      const held = this.#tune.get(ear);
      if (
        held !== undefined &&
        held.patterns.length === patterns.length &&
        held.patterns.every((p, i) => p === patterns[i])
      )
        continue;
      // A different eligibility policy: whatever this ear had open was under the old one.
      if (held !== undefined) {
        this.#count("break_policy_changed");
        for (const subject of this.#subjects.values()) {
          if (subject.ear === ear) close(subject, "policy_changed");
        }
      }
      this.#tune.set(ear, { patterns, version: (held?.version ?? 0) + 1 });
      for (const p of patterns) {
        const colon = p.indexOf(":");
        const station = p.slice(0, colon);
        if (station !== "*") this.#ensure(ear, station, p.slice(colon + 1), at);
      }
    }
  }

  #admit(
    a: { station: string; stream: string; key: string },
    at: number,
    close: (subject: Subject, reason: CloseReason) => void,
  ): void {
    for (const ear of this.#ears) {
      const tune = this.#tune.get(ear);
      if (tune === undefined || !tunes(tune.patterns, a.station, a.stream))
        continue;
      const subject = this.#ensure(ear, a.station, a.stream, at);
      if (subject === undefined || subject.key === a.key) continue;
      if (subject.key !== null) {
        this.#count("break_subject_rebound");
        close(subject, "subject_rebound");
        this.#sig?.rebound(subject.id);
      } else {
        this.#sig?.bind(subject.id, a.key, subject.open?.id ?? null);
        if (subject.open !== null) {
          subject.open.key = a.key;
          this.#resize(subject.open);
        }
      }
      subject.key = a.key;
      this.#resizeSubject(subject);
      this.#persist(() => this.#store.saveSubject(subject), [subject.id], true);
    }
  }

  #subjectKey(ear: string, station: string, stream: string): string {
    return JSON.stringify([ear, station, stream]);
  }

  /** The subject, tracked from now if a slot and the budgets allow; undefined otherwise. */
  #ensure(
    ear: string,
    station: string,
    stream: string,
    at: number,
  ): Subject | undefined {
    const k = this.#subjectKey(ear, station, stream);
    const held = this.#subjects.get(k);
    if (held !== undefined) return held;
    const subject: Subject = {
      id: this.#nextSubject,
      ear,
      station,
      stream,
      key: null,
      trackedSince: at,
      dropped: 0,
      droppedThrough: null,
      open: null,
      closed: [],
      bytes: 0,
    };
    subject.bytes = this.#subjectBytes(subject);
    const tooLong =
      station.length > this.bounds.nameChars ||
      stream.length > this.bounds.nameChars;
    if (
      tooLong ||
      this.#subjects.size >= this.bounds.subjects ||
      !this.#makeRoom(1, subject.bytes)
    ) {
      // Never an eviction of a tracked subject: the newcomer goes untracked, and says so.
      if (this.#refused.size < 256) {
        if (!this.#refused.has(k)) {
          this.#refused.add(k);
          this.#count("not_tracked");
        }
      } else this.#count("not_tracked");
      return undefined;
    }
    this.#nextSubject += 1;
    this.#subjects.set(k, subject);
    this.#rows += 1;
    this.#bytes += subject.bytes;
    this.#write(() => this.#store.saveSubject(subject));
    return subject;
  }

  #close(subject: Subject, reason: CloseReason, at: number): void {
    const open = subject.open;
    if (open === null) return;
    subject.open = null;
    open.closedAt = Math.max(at, open.throughAt);
    open.reason = reason;
    open.dirty = false;
    this.#bytes -= open.bytes;
    open.bytes = this.#intervalBytes(open);
    this.#bytes += open.bytes;
    subject.closed.push(open);
    this.#count(`closed_${reason}`);
    this.#persist(() => this.#store.saveIntervals([open]), [subject.id]);
    // A closed row is a little longer than the open one it was.
    this.#makeRoom(0, 0);
  }

  #closeAll(reason: CloseReason, at: number): void {
    for (const subject of this.#subjects.values())
      this.#close(subject, reason, at);
  }

  /** Drop `subject`'s oldest closed interval, counted against it. */
  #dropOldest(subject: Subject): void {
    const gone = subject.closed.shift();
    if (gone === undefined) return;
    subject.dropped += 1;
    subject.droppedThrough = Math.max(
      subject.droppedThrough ?? -Infinity,
      gone.closedAt ?? gone.throughAt,
    );
    this.#rows -= 1;
    this.#bytes -= gone.bytes;
    this.#resizeSubject(subject);
    this.#count("dropped_intervals");
    this.#sig?.dropWindow(gone.id);
    this.#persist(
      () => {
        this.#store.deleteIntervals([gone.id]);
        this.#store.saveSubject(subject);
      },
      [subject.id],
      true,
    );
  }

  /** Free room for `rows` more rows and `bytes` more bytes, oldest closed first. */
  #makeRoom(rows: number, bytes: number): boolean {
    while (
      this.#rows + rows > this.bounds.global ||
      this.#bytes + bytes > this.bounds.bytes
    ) {
      let oldest: Subject | undefined;
      for (const s of this.#subjects.values()) {
        const first = s.closed[0];
        if (first === undefined) continue;
        if (
          oldest === undefined ||
          first.closedAt! < oldest.closed[0]!.closedAt!
        )
          oldest = s;
      }
      if (oldest === undefined) return false;
      this.#dropOldest(oldest);
    }
    return true;
  }

  /**
   * The row and byte bounds hold after rows grew in place (🌫's named limit on #152): drop
   * closed rows first; with none left, close the oldest open interval (`limit_event`) so it
   * can go too. Only subject markers left over the bound can't give way: that is counted
   * (`over_budget`), and no subject is admitted while it lasts.
   */
  #holdBound(at: number): void {
    while (!this.#makeRoom(0, 0)) {
      let oldest: Subject | undefined;
      for (const s of this.#subjects.values()) {
        if (
          s.open !== null &&
          (oldest === undefined || s.open.fromAt < oldest.open!.fromAt)
        )
          oldest = s;
      }
      if (oldest === undefined) {
        this.#count("over_budget");
        return;
      }
      this.#count("break_limit_event");
      this.#close(oldest, "limit_event", at);
    }
  }

  /** The horizon moved: drop what ended before it, and trim what started before it. */
  #retain(at: number): void {
    const horizon = at - this.bounds.retentionMs;
    const trimmed: Interval[] = [];
    for (const subject of [...this.#subjects.values()]) {
      // An open interval whose last certified step is past the horizon has no retained
      // evidence left: it closes, and goes with the rest (never a trimmed, reversed range).
      if (subject.open !== null && subject.open.throughAt < horizon)
        this.#close(subject, "retention_expired", at);
      while (
        subject.closed[0] !== undefined &&
        subject.closed[0].throughAt < horizon
      ) {
        this.#count("retention_dropped");
        this.#dropOldest(subject);
      }
      for (const i of [
        ...subject.closed,
        ...(subject.open ? [subject.open] : []),
      ]) {
        if (i.fromAt < horizon) {
          i.fromAt = horizon;
          i.trimmed = true;
          this.#resize(i);
          trimmed.push(i);
        }
      }
      // A subject no ear tunes now, with nothing retained, gives its slot back.
      if (
        subject.open === null &&
        subject.closed.length === 0 &&
        !this.#tuned(subject) &&
        subject.trackedSince < horizon
      ) {
        this.#subjects.delete(
          this.#subjectKey(subject.ear, subject.station, subject.stream),
        );
        this.#rows -= 1;
        this.#bytes -= subject.bytes;
        this.#sig?.forgetSubject(subject.id);
        this.#persist(
          () => this.#store.deleteSubject(subject.id),
          [subject.id],
          true,
        );
      }
    }
    if (trimmed.length > 0) {
      // A trimmed open interval carries its in-memory `through`: its window's rows and counts
      // go in the same write, or that write would make `through` durable ahead of them (🌫 1).
      this.#persist(
        () => this.#store.saveIntervals(trimmed),
        trimmed.map((i) => i.subject),
      );
      this.#holdBound(at);
    }
  }

  /**
   * Write `through` for open intervals and the counters. Never moves `through`. The bounds
   * are held first, so what is written (rows, deletions, counters) is the bound state, and
   * the counters written include every drop and limit event that pass made (🌫 on #156).
   */
  checkpoint(): void {
    // Never a write over history this start hasn't read: read it first, or write nothing.
    if (!this.#restored && !this.#restore()) return;
    const at = this.#last?.at ?? this.#now();
    if (this.#last !== undefined) {
      this.#retain(at);
      this.#sig?.retain(at);
    }
    // A row grows a little as `through` moves: account it, then hold the bounds.
    for (const s of this.#subjects.values()) {
      if (s.open?.dirty) this.#resize(s.open);
    }
    this.#holdBound(at);
    // After the bound pass: a row it closed was written then, and is no longer dirty.
    const dirty: Interval[] = [];
    for (const s of this.#subjects.values()) {
      if (s.open?.dirty) dirty.push(s.open);
    }
    const wasDurable = this.#durable;
    const sig = this.#sig;
    let commit: (() => void) | undefined;
    const ok = this.#write(() => {
      if (!wasDurable) {
        // Writes (deletions too) were skipped while the store failed: replace the file's
        // rows with exactly what memory holds, bound already held, before anything may open.
        const subjects = [...this.#subjects.values()];
        this.#store.replaceAll(
          subjects,
          subjects.flatMap((s) => [...s.closed, ...(s.open ? [s.open] : [])]),
        );
        if (sig !== undefined) {
          this.#store.replaceSignals(sig.all());
          commit = () => sig.written();
        }
      } else {
        this.#store.saveIntervals(dirty);
        if (sig !== undefined) {
          // Every open window's rows go with its interval's through, in this one write.
          const t = sig.take("all", false);
          this.#store.writeSignals(t.delta);
          commit = t.commit;
        }
      }
    }, true);
    if (ok) {
      commit?.();
      for (const i of dirty) i.dirty = false;
      // A write worked again: intervals may open on the next certified step, never before.
      if (!wasDurable) this.#durable = true;
    }
  }

  /**
   * Run a store write; a failure closes everything and stops opening. Every write carries
   * the counters as they stand, in the same transaction (frond-ear#162, 🌿's P3 on #161): a
   * mark in the file (a close, a drop against its subject) never lands without the counts
   * made with it, and a failed write lands neither.
   */
  #write(fn: () => void, retry = false): boolean {
    // Never a write while the file is unread, retry or not (#162).
    if (!this.#restored || (!this.#durable && !retry)) return false;
    try {
      this.#store.atomic(() => {
        fn();
        this.#store.saveCounters(this.#counters);
      });
      return true;
    } catch {
      if (this.#durable) {
        this.#durable = false;
        this.#count("durability_failed");
        const at = this.#last?.at ?? this.#now();
        for (const subject of this.#subjects.values()) {
          const open = subject.open;
          if (open === null) continue;
          subject.open = null;
          open.closedAt = Math.max(at, open.throughAt);
          open.reason = "durability_failed";
          this.#resize(open);
          subject.closed.push(open);
        }
        // Those closures grew their rows: memory keeps the bounds while writes fail. The
        // drops can't be written now (#write skips them); the recovering checkpoint's
        // replaceAll writes exactly what memory holds.
        this.#holdBound(at);
      }
      return false;
    }
  }

  /**
   * A store write that carries signal accounting with it (slice 2), in one transaction: the
   * pending puts of `subjects` ("all": every subject), or only their deletions and meta
   * (`deletesOnly`, for a write that carries no `through`). Off, it is `#write` alone.
   */
  #persist(
    fn: () => void,
    subjects: readonly number[] | "all",
    deletesOnly = false,
  ): boolean {
    const sig = this.#sig;
    if (sig === undefined) return this.#write(fn);
    let commit: (() => void) | undefined;
    // #write runs it all as one transaction, the counters with it.
    const ok = this.#write(() => {
      fn();
      const t = sig.take(subjects, deletesOnly);
      this.#store.writeSignals(t.delta);
      commit = t.commit;
    });
    if (ok) commit?.();
    return ok;
  }

  #count(name: string): void {
    this.#counters[name] = (this.#counters[name] ?? 0) + 1;
  }

  /** Re-account one row's stored JSON after it changed. */
  #resize(i: Interval): void {
    this.#bytes -= i.bytes;
    i.bytes = this.#intervalBytes(i);
    this.#bytes += i.bytes;
  }

  #resizeSubject(s: Subject): void {
    this.#bytes -= s.bytes;
    s.bytes = this.#subjectBytes(s);
    this.#bytes += s.bytes;
  }

  #intervalBytes(i: Interval): number {
    const { bytes: _b, dirty: _d, ...row } = i;
    return Buffer.byteLength(JSON.stringify(row));
  }

  #subjectBytes(s: Subject): number {
    return Buffer.byteLength(
      JSON.stringify({
        id: s.id,
        ear: s.ear,
        station: s.station,
        stream: s.stream,
        key: s.key,
        trackedSince: s.trackedSince,
        dropped: s.dropped,
        droppedThrough: s.droppedThrough,
      }),
    );
  }

  // ---- export

  #generationTag(): string {
    const tunes = this.#ears.map((ear) => this.#tune.get(ear)?.version ?? 0);
    return JSON.stringify([
      this.#boot,
      this.#generation?.run ?? null,
      this.#generation?.conn ?? 0,
      tunes,
    ]);
  }

  /**
   * One page of `coverage-export/0` for `ear` (and one subject, if named). Without a
   * cursor it captures a new view at T; with one it serves that view's next page or refuses.
   */
  exportPage(request: {
    ear: string;
    subject?: string;
    cursor?: string;
  }): CoverageExportResult {
    const nowMono = this.#mono();
    for (const [id, v] of this.#views) {
      if (nowMono - v.mono > this.bounds.viewTtlMs) this.#views.delete(id);
    }
    if (!this.#ears.includes(request.ear))
      return refuse("unknown_ear", `no such ear: ${request.ear}`);
    let view: View;
    let offset = 0;
    if (request.cursor !== undefined) {
      const m =
        /^v([0-9]{1,9}):([0-9a-f]{8}(?:\+[0-9a-f]{8}){3}):([0-9]{1,9}):([0-9a-f]{12})$/u.exec(
          request.cursor,
        );
      // A cursor without a start tag is from a build before frond-ear#167: another start too.
      const untagged =
        m === null &&
        /^v[0-9]{1,9}:[0-9]{1,9}:[0-9a-f]{12}$/u.test(request.cursor);
      if (m === null && !untagged)
        return refuse("cursor_malformed", "cursor is malformed");
      // A view lives only in this start's memory: another start's tag names none of them, even
      // when this start holds a view of the same number with the same rows (🪨 on #168).
      const held =
        m === null || m[2] !== this.#start
          ? undefined
          : this.#views.get(Number(m[1]));
      if (m === null || held === undefined)
        return refuse(
          "view_expired",
          "that export view is gone (expired, evicted or from another daemon start): start again without a cursor",
        );
      if (
        held.digest !== m[4] ||
        held.ear !== request.ear ||
        held.subject !== (request.subject ?? null)
      )
        return refuse(
          "cursor_mismatch",
          "the cursor belongs to another view, ear or subject",
        );
      if (held.generation !== this.#generationTag())
        return refuse(
          "generation_changed",
          "the source generation or applied tune moved since this view was captured: start again without a cursor",
        );
      view = held;
      offset = Number(m[3]);
      if (offset >= view.rows.length && offset !== 0)
        return refuse("cursor_mismatch", "the cursor is past the view's end");
    } else {
      view = this.#capture(request.ear, request.subject ?? null, nowMono);
    }
    const rows = view.rows.slice(offset, offset + this.bounds.pageRows);
    const next = offset + rows.length;
    return {
      ok: true,
      doc: {
        ...view.head,
        page: {
          offset,
          rows: rows.length,
          total: view.rows.length,
          ...(next < view.rows.length
            ? { next: `v${view.id}:${this.#start}:${next}:${view.digest}` }
            : {}),
        },
        rows,
      },
    };
  }

  // ---- signal accounting (slice 2)

  /** A window's summary, or null when none was recorded (an interval from before signals). */
  #windowSignals(interval: number): Record<string, unknown> | null {
    const w = this.#sig!.window(interval);
    if (w === undefined) return null;
    return {
      state: w.state,
      ...(w.reason !== null ? { unknown_reason: w.reason } : {}),
      window: `w${w.interval}`,
      novel: w.novel,
      repeats: w.repeats,
      seeded: w.seeded,
      late: w.late,
      expired_on_arrival: w.expired,
      last_novel_at: w.lastNovelAt === null ? null : iso(w.lastNovelAt),
      adm_seq_from: w.admFrom,
      adm_seq_through: w.admThrough,
    };
  }

  /** The subject's signals now: its open window's, or unknown and why. */
  #subjectSignals(
    s: Subject,
    coverage: { coverage: string; unknown_reason?: string },
  ): Record<string, unknown> {
    if (coverage.coverage !== "evidence" || s.open === null)
      return {
        state: "unknown",
        // What keeps coverage itself unknown keeps the signals unknown too.
        unknown_reason: coverage.unknown_reason ?? "no_open_interval",
        window: null,
      };
    return (
      this.#windowSignals(s.open.id) ?? {
        state: "unknown",
        unknown_reason: "not_recorded",
        window: null,
      }
    );
  }

  #signalHead(): Record<string, unknown> {
    const sig = this.#sig!;
    const b = sig.bounds;
    return {
      bounds: {
        dedup_per_subject: b.dedupPerSubject,
        dedup_global: b.dedupGlobal,
        log_per_subject: b.logPerSubject,
        bytes: b.bytes,
        retention_s: Math.round(b.retentionMs / 1_000),
        tombstone_s: Math.round(b.tombstoneMs / 1_000),
        page_rows: b.pageRows,
      },
      accounting: {
        identities: sig.identities,
        log_rows: sig.logRows,
        bytes: sig.bytes,
        ...Object.fromEntries(
          SIGNAL_COUNTERS.map((k) => [k, sig.counters[k] ?? 0]),
        ),
        durability_failed: this.#counters.durability_failed ?? 0,
      },
    };
  }

  #cursorDigest(ear: string, s: Subject, i: Interval): string {
    return short(
      JSON.stringify([
        this.#boot,
        ear,
        s.station,
        s.stream,
        i.key,
        i.id,
        i.run,
        i.conn,
        i.policy,
      ]),
      12,
    );
  }

  /**
   * One page of one window's admission cursor (`coverage-signals/1`), read-only but for the
   * retention it applies at its cut T first, as an export does.
   *
   * - No `after`: from the start of the subject's open window (refused `no_open_window` when
   *   there is none). With `after` (a page's `next`): rows with adm_seq above its `since`, of
   *   that window only, open or closed; a cursor never runs into another window.
   * - At most `pageRows` rows, oldest first. `more` says rows above the last one exist now;
   *   `next` carries the last row's adm_seq (an empty page repeats `since`: nothing newer is an
   *   answer, not a refusal).
   * - Refused, by name: `cursor_malformed`; `cursor_generation_changed` (another daemon start,
   *   even at the same boot: its 128-bit start tag, frond-ear#167);
   *   `cursor_mismatch` (another ear, subject, key or window, or a since outside the window);
   *   `window_gone` (dropped by a bound or retention); `cursor_overrun` (rows above `since`
   *   were dropped from the ring: never a short list).
   */
  signalsPage(request: {
    ear: string;
    subject: string;
    after?: string;
  }): CoverageExportResult {
    const sig = this.#sig;
    if (sig === undefined)
      return refuse(
        "signals_off",
        "signal accounting is off (canticle.coverage.signals, read at the daemon's start)",
      );
    if (!this.#ears.includes(request.ear))
      return refuse("unknown_ear", `no such ear: ${request.ear}`);
    const colon = request.subject.indexOf(":");
    const subject =
      colon <= 0
        ? undefined
        : this.#subjects.get(
            this.#subjectKey(
              request.ear,
              request.subject.slice(0, colon),
              request.subject.slice(colon + 1),
            ),
          );
    if (subject === undefined)
      return refuse(
        "unknown_subject",
        "this ear tracks no such station:stream",
      );
    if (this.#withhold(subject.station) || this.#withhold(subject.stream))
      return refuse("withheld", "that subject's name can't be printed");
    const T = this.#last?.at ?? null;
    if (T !== null) {
      this.#retain(T);
      sig.retain(T);
    }
    let interval: Interval | undefined;
    let since: number;
    if (request.after === undefined) {
      interval = subject.open ?? undefined;
      if (interval === undefined)
        return refuse(
          "no_open_window",
          "the subject has no open window now: nothing to read from its start",
        );
      const w = sig.window(interval.id);
      if (w === undefined)
        return refuse("window_gone", "that window was not recorded");
      since = w.admBase;
    } else {
      const m =
        /^s([0-9]{1,9}):([0-9a-f]{8}(?:\+[0-9a-f]{8}){3}):([0-9]{1,9}):([0-9]{1,15}):([0-9a-f]{12})$/u.exec(
          request.after,
        );
      // A cursor without a start tag is from a build before frond-ear#167: another start too.
      const untagged =
        m === null &&
        /^s[0-9]{1,9}:[0-9]{1,9}:[0-9]{1,15}:[0-9a-f]{12}$/u.test(
          request.after,
        );
      if (m === null && !untagged)
        return refuse("cursor_malformed", "cursor is malformed");
      if (m === null || Number(m[1]) !== this.#boot || m[2] !== this.#start)
        return refuse(
          "cursor_generation_changed",
          "the cursor is from another daemon start: read again without one",
        );
      const id = Number(m[3]);
      interval = [
        ...subject.closed,
        ...(subject.open ? [subject.open] : []),
      ].find((i) => i.id === id);
      if (interval === undefined) {
        const elsewhere = [...this.#subjects.values()].some(
          (o) => o.open?.id === id || o.closed.some((i) => i.id === id),
        );
        return elsewhere
          ? refuse("cursor_mismatch", "the cursor belongs to another subject")
          : refuse(
              "window_gone",
              "that window is no longer retained (a bound or retention dropped it)",
            );
      }
      if (this.#cursorDigest(request.ear, subject, interval) !== m[5])
        return refuse(
          "cursor_mismatch",
          "the cursor belongs to another ear, key or window",
        );
      since = Number(m[4]);
    }
    const w = sig.window(interval.id);
    if (w === undefined)
      return refuse("window_gone", "that window was not recorded");
    const head = w.admThrough ?? w.admBase;
    if (since < w.admBase || since > head)
      return refuse("cursor_mismatch", "since is outside this window");
    const kept = sig.rows(interval.id);
    const tail = kept[0]?.adm ?? null;
    if (since < head && (tail === null || tail > since + 1)) {
      sig.count("cursor_overrun");
      return refuse(
        "cursor_overrun",
        `rows above ${since} were dropped from the ring (its tail is ${tail ?? "empty"}): read again without a cursor`,
      );
    }
    const page = kept
      .filter((r) => r.adm > since)
      .slice(0, sig.bounds.pageRows);
    const last = page.at(-1)?.adm ?? since;
    const digest = this.#cursorDigest(request.ear, subject, interval);
    const tag = (run: string | null) =>
      run === null ? null : `run:${short(run, 8)}`;
    return {
      ok: true,
      doc: {
        kind: COVERAGE_SIGNALS_KIND,
        ear: request.ear,
        subject: `${subject.station}:${subject.stream}`,
        vocabulary: ["evidence", "unknown"],
        cut: { T: T === null ? null : iso(T), captured_at: iso(this.#now()) },
        window: {
          id: `w${interval.id}`,
          state: interval.closedAt === null ? "open" : "closed",
          close_reason: interval.reason,
          generation: {
            boot: interval.boot,
            run: tag(interval.run),
            conn: interval.conn,
          },
          policy_version: interval.policy,
          from: iso(interval.fromAt),
          through: iso(interval.throughAt),
        },
        signals: this.#windowSignals(interval.id),
        ring: { tail, head: w.admThrough },
        after: since,
        rows: page.map((r) => ({
          adm_seq: r.adm,
          observed_at: iso(r.at),
          rec_seq: r.recSeq,
          epoch: r.epoch,
          seq: r.seq,
          origin: r.origin,
          late: r.late,
          expired: r.expired,
          local_expiry_at: iso(r.localExpiryAt),
        })),
        page: {
          rows: page.length,
          more: last < head,
          next: `s${this.#boot}:${this.#start}:${interval.id}:${last}:${digest}`,
        },
      },
    };
  }

  #capture(ear: string, only: string | null, mono: number): View {
    const T = this.#last?.at ?? null;
    if (T !== null) {
      this.#retain(T);
      this.#sig?.retain(T);
    }
    const horizon = T === null ? null : T - this.bounds.retentionMs;
    const subjects = [...this.#subjects.values()]
      .filter(
        (s) =>
          s.ear === ear &&
          (only === null || `${s.station}:${s.stream}` === only),
      )
      .sort((a, b) =>
        a.station === b.station
          ? a.stream < b.stream
            ? -1
            : a.stream > b.stream
              ? 1
              : 0
          : a.station < b.station
            ? -1
            : 1,
      );
    const tag = (run: string | null) =>
      run === null ? null : `run:${short(run, 8)}`;
    const rows: Array<Record<string, unknown>> = [];
    let withheld = 0;
    for (const s of subjects) {
      if (this.#withhold(s.station) || this.#withhold(s.stream)) {
        withheld += 1;
        continue;
      }
      const name = `${s.station}:${s.stream}`;
      const retainedFrom = Math.max(
        s.trackedSince,
        s.droppedThrough ?? -Infinity,
        horizon ?? -Infinity,
      );
      const open = s.open;
      const coverage =
        this.#contract !== "host-daemon/1"
          ? { coverage: "unknown", unknown_reason: "source_unproven" }
          : open !== null && open.fromAt > open.throughAt
            ? // Never evidence for a reversed range, however it came about (🌫 F2).
              { coverage: "unknown", unknown_reason: "invalid_range" }
            : open === null
              ? {
                  coverage: "unknown",
                  // What keeps it shut now, before why the last interval closed.
                  unknown_reason: !this.#restored
                    ? "restore_failed"
                    : !this.#durable
                      ? "durability_failed"
                      : !this.#tuned(s)
                        ? "untuned"
                        : this.#needsBaseline
                          ? "awaiting_baseline"
                          : (s.closed.at(-1)?.reason ?? "no_interval_yet"),
                }
              : {
                  coverage: "evidence",
                  evidence: {
                    from: iso(open.fromAt),
                    through: iso(open.throughAt),
                    through_rec_seq: open.throughRecSeq,
                  },
                };
      rows.push({
        kind: "subject",
        subject: name,
        tuned: this.#tuned(s),
        key_bound: s.key !== null,
        tracked_since: iso(s.trackedSince),
        retained_from: iso(retainedFrom),
        dropped_intervals: s.dropped,
        truncated: s.dropped > 0,
        ...coverage,
        ...(this.#sig !== undefined
          ? { signals: this.#subjectSignals(s, coverage) }
          : {}),
      });
      for (const i of [...s.closed, ...(open ? [open] : [])]) {
        rows.push({
          kind: "interval",
          subject: name,
          state: i.closedAt === null ? "open" : "closed",
          generation: { boot: i.boot, run: tag(i.run), conn: i.conn },
          policy_version: i.policy,
          from: iso(i.fromAt),
          from_trimmed: i.trimmed,
          through: iso(i.throughAt),
          through_rec_seq: i.throughRecSeq,
          // Monotonic, within the interval's own boot; none for a trimmed start.
          duration_ms: i.trimmed
            ? null
            : Math.round(i.throughMono - i.fromMono),
          closed_at: i.closedAt === null ? null : iso(i.closedAt),
          close_reason: i.reason,
          ...(this.#sig !== undefined
            ? { signals: this.#windowSignals(i.id) }
            : {}),
        });
      }
    }
    const digest = short(JSON.stringify(rows), 12);
    const id = this.#nextView++;
    const view: View = {
      id,
      ear,
      subject: only,
      T,
      capturedAt: this.#now(),
      mono,
      generation: this.#generationTag(),
      digest,
      rows,
      head: {
        kind:
          this.#sig !== undefined
            ? COVERAGE_EXPORT_KIND_SIGNALS
            : COVERAGE_EXPORT_KIND,
        ear,
        ...(only !== null ? { subject: only } : {}),
        vocabulary: ["evidence", "unknown"],
        signal_accounting: this.#sig !== undefined ? "cursor/1" : "none",
        cut: {
          T: T === null ? null : iso(T),
          captured_at: iso(this.#now()),
          view: `v${id}`,
          digest,
        },
        source: {
          contract: this.#contract,
          generation:
            this.#generation === null
              ? null
              : {
                  boot: this.#boot,
                  run: tag(this.#generation.run),
                  conn: this.#generation.conn,
                },
          durable: this.#durable,
          restored: this.#restored,
        },
        bounds: {
          subjects: this.bounds.subjects,
          rows_per_subject: this.bounds.perSubject,
          retention_s: Math.round(this.bounds.retentionMs / 1_000),
          rows: this.bounds.global,
          bytes: this.bounds.bytes,
          page_rows: this.bounds.pageRows,
          views: this.bounds.views,
          view_ttl_s: Math.round(this.bounds.viewTtlMs / 1_000),
        },
        accounting: {
          withheld_subjects: withheld,
          subjects: this.#subjects.size,
          rows: this.#rows,
          bytes: this.#bytes,
          not_tracked: this.#counters.not_tracked ?? 0,
          dropped_intervals: this.#counters.dropped_intervals ?? 0,
          retention_dropped: this.#counters.retention_dropped ?? 0,
          breaks: Object.fromEntries(
            Object.entries(this.#counters)
              .filter(([k]) => k.startsWith("break_"))
              .map(([k, v]): [string, number] => [k.slice("break_".length), v])
              .sort(([a], [b]) => (a < b ? -1 : 1)),
          ),
          durability_failed: this.#counters.durability_failed ?? 0,
          recorder_invariant: this.#counters.recorder_invariant ?? 0,
        },
        ...(this.#sig !== undefined ? { signals: this.#signalHead() } : {}),
      },
    };
    this.#views.set(id, view);
    while (this.#views.size > this.bounds.views) {
      this.#views.delete(this.#views.keys().next().value!);
    }
    return view;
  }
}

function refuse(reason: string, text: string): CoverageExportResult {
  return {
    ok: false,
    reason,
    text: `coverage-export refused (${reason}): ${text}`,
  };
}
