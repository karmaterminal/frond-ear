// Receiver coverage intervals (frond-ear#150 slices 0 and 1; 🌫's design cut and scope yes).
//
// What an interval says, and all it says: this ear's stated local observation path for one
// concrete station:stream was available, unbroken, from `from` through `through`. It never
// says nothing arrived, that every UDP emission reached the host daemon, or that a station was
// healthy. The output vocabulary is `evidence` and `unknown`; nothing here says `quiet`, and
// signal accounting (did an eligible item arrive?) is a later slice, not this one.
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
//   included, writes nothing at all, so no history it never read is replaced and no row is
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

import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { tunes } from "./tune.ts";

export const COVERAGE_EXPORT_KIND = "coverage-export/0";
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

/** The stored counters: absent is none; anything but an object of counts is refused. */
function readCounters(text: string | undefined): Record<string, number> {
  if (text === undefined) return {};
  const value: unknown = JSON.parse(text);
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value) ||
    !Object.values(value).every((n) => Number.isSafeInteger(n) && n >= 0)
  )
    throw new Error("coverage.db: the stored counters are not counts");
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

  constructor(path: string, owner: string) {
    this.#db = new DatabaseSync(path);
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
        this.#db.close();
        throw new CoverageOwnerError(
          "coverage.db has rows but no owner (written before owners): refusing to claim it",
        );
      }
      this.#db
        .prepare("INSERT INTO meta (k, v) VALUES ('owner', ?)")
        .run(owner);
    } else if (held.v !== owner) {
      this.#db.close();
      throw new CoverageOwnerError(
        "coverage.db belongs to another daemon (another database or endpoint): refusing to open it",
      );
    }
  }

  /**
   * Bump the boot counter and read everything back, in one transaction: if any of it fails,
   * the file is as it was (frond-ear#162).
   */
  restore(): CoverageSnapshot {
    let snap: CoverageSnapshot | undefined;
    this.atomic(() => {
      snap = this.#read();
    });
    return snap!;
  }

  #read(): CoverageSnapshot {
    const row = this.#db
      .prepare("SELECT v FROM meta WHERE k = 'boot'")
      .get() as { v: string } | undefined;
    const held = row === undefined ? 0 : Number(row.v);
    // Read and check everything before the boot is taken (🌿's P3 on #163): a stored account
    // this can't read is a restore failure, rolled back, never a start that throws after it.
    if (!Number.isSafeInteger(held) || held < 0)
      throw new Error("coverage.db: the stored boot is not a count");
    const counters = readCounters(
      (
        this.#db.prepare("SELECT v FROM meta WHERE k = 'counters'").get() as
          | { v: string }
          | undefined
      )?.v,
    );
    const subjects = (
      this.#db.prepare("SELECT * FROM subjects ORDER BY id").all() as Array<
        Record<string, unknown>
      >
    ).map((r) => ({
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
    const intervals = (
      this.#db.prepare("SELECT * FROM intervals ORDER BY id").all() as Array<
        Record<string, unknown>
      >
    ).map((r) => ({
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
    const boot = held + 1;
    this.#db
      .prepare("INSERT OR REPLACE INTO meta (k, v) VALUES ('boot', ?)")
      .run(String(boot));
    return { boot, counters, subjects, intervals };
  }

  saveSubject(s: Omit<Subject, "open" | "closed" | "bytes">): void {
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
      );
  }

  deleteSubject(id: number): void {
    this.#db.prepare("DELETE FROM subjects WHERE id = ?").run(id);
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
    const del = this.#db.prepare("DELETE FROM intervals WHERE id = ?");
    for (const id of ids) del.run(id);
  }

  saveCounters(counters: Record<string, number>): void {
    this.#db
      .prepare("INSERT OR REPLACE INTO meta (k, v) VALUES ('counters', ?)")
      .run(JSON.stringify(counters));
  }

  /**
   * Run `fn`'s writes as one transaction: all of them land, or none (a nested call is a
   * savepoint). The recorder writes every change with the counters as they stand (#162).
   */
  atomic(fn: () => void): void {
    const outer = this.#depth === 0;
    this.#db.exec(outer ? "BEGIN" : "SAVEPOINT coverage_write");
    this.#depth += 1;
    try {
      fn();
      this.#db.exec(outer ? "COMMIT" : "RELEASE coverage_write");
    } catch (error) {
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
  /**
   * A station or stream name the export must not print (the daemon passes house-export's
   * identity check): its subject is left out of the view and counted as withheld.
   */
  withhold?: (name: string) => boolean;
  /** The recorder's own monotonic clock, to judge a step's lag. */
  monotonic?: () => number;
  now?: () => number;
  timers?: {
    setTimeout(callback: () => void, ms: number): unknown;
    clearTimeout(handle: unknown): void;
  };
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
  #timer: unknown;
  #boot = 0;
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
    this.#restore();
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
    try {
      snap = this.#store.restore();
    } catch {
      if (this.#durable) {
        this.#durable = false;
        this.#count("durability_failed");
      }
      return false;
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
    for (const subject of byId.values()) {
      subject.closed.sort((a, b) => a.closedAt! - b.closedAt! || a.id - b.id);
      this.#rows += 1 + subject.closed.length;
      this.#bytes += subject.bytes;
      for (const i of subject.closed) this.#bytes += i.bytes;
    }
    // Read and applied: from here on writes are of history this start has read.
    this.#restored = true;
    this.#write(() => this.#store.saveIntervals(closedNow));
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
    this.#write(() => {});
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
    for (const b of s.breaks) {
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
    if (s.progress === undefined || !verdict.ok || all !== undefined) return;
    if (this.#needsBaseline) return;
    // Unread implies not durable; checked as well, so the rule doesn't rest on that alone.
    if (!this.#durable || !this.#restored) return;
    const opened: Interval[] = [];
    for (const subject of this.#subjects.values()) {
      if (broken.has(subject) || !this.#tuned(subject)) continue;
      const open = subject.open;
      if (open !== null) {
        open.throughAt = s.at;
        open.throughMono = s.mono;
        open.throughRecSeq = s.progress.recSeq;
        open.dirty = true;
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
    }
    if (opened.length > 0) this.#write(() => this.#store.saveIntervals(opened));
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
      } else if (subject.open !== null) {
        subject.open.key = a.key;
        this.#resize(subject.open);
      }
      subject.key = a.key;
      this.#resizeSubject(subject);
      this.#write(() => this.#store.saveSubject(subject));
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
    this.#write(() => this.#store.saveIntervals([open]));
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
    this.#write(() => {
      this.#store.deleteIntervals([gone.id]);
      this.#store.saveSubject(subject);
    });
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
        this.#write(() => this.#store.deleteSubject(subject.id));
      }
    }
    if (trimmed.length > 0) {
      this.#write(() => this.#store.saveIntervals(trimmed));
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
    if (this.#last !== undefined) this.#retain(at);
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
    const ok = this.#write(() => {
      if (!wasDurable) {
        // Writes (deletions too) were skipped while the store failed: replace the file's
        // rows with exactly what memory holds, bound already held, before anything may open.
        const subjects = [...this.#subjects.values()];
        this.#store.replaceAll(
          subjects,
          subjects.flatMap((s) => [...s.closed, ...(s.open ? [s.open] : [])]),
        );
      } else this.#store.saveIntervals(dirty);
    }, true);
    if (ok) {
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
      const m = /^v([0-9]{1,9}):([0-9]{1,9}):([0-9a-f]{12})$/u.exec(
        request.cursor,
      );
      if (m === null) return refuse("cursor_malformed", "cursor is malformed");
      const held = this.#views.get(Number(m[1]));
      if (held === undefined)
        return refuse(
          "view_expired",
          "that export view is gone (expired, evicted or from another daemon start): start again without a cursor",
        );
      if (
        held.digest !== m[3] ||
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
      offset = Number(m[2]);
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
            ? { next: `v${view.id}:${next}:${view.digest}` }
            : {}),
        },
        rows,
      },
    };
  }

  #capture(ear: string, only: string | null, mono: number): View {
    const T = this.#last?.at ?? null;
    if (T !== null) this.#retain(T);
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
        kind: COVERAGE_EXPORT_KIND,
        ear,
        ...(only !== null ? { subject: only } : {}),
        vocabulary: ["evidence", "unknown"],
        signal_accounting: "none",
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
