/**
 * The wake ledger (#111): daemon-held schedules and GitHub watches, the durable
 * occurrences they write when they come due, and each delivery of those occurrences
 * under its own nonce.
 *
 * A trigger and the occurrence it owes are one transaction: either the occurrence is
 * written and the trigger advanced (or retired) together, or neither is. An occurrence
 * absorbs further due ticks only until it is first delivered; from then on it is frozen,
 * so a delivery's nonce settles exactly what that delivery showed and nothing later.
 */
import type { DatabaseSync } from "node:sqlite";

export type ScheduleKind = "at" | "every" | "github";

/** `done`: a one-shot fired, or a watch's trigger did. The rest end without firing. */
export type ScheduleState =
  | "active"
  | "done"
  | "cancelled"
  | "expired"
  | "orphaned"
  | "failed";

export interface Schedule {
  id: number;
  ear: string;
  /** The session that set it: the only one shown its note, its target and its wakes. */
  setter: string;
  kind: ScheduleKind;
  note: string;
  periodMs: number | null;
  firstDue: number | null;
  /** A time schedule's next tick; a watch's next poll. Null once ended. */
  nextDue: number | null;
  /** A watch's target (JSON); null for a time schedule. */
  target: string | null;
  /** A watch's cursor (JSON): baseline, ETags, page. */
  cursor: string | null;
  /** A watch's consecutive retryable failures. */
  failures: number;
  failingSince: number | null;
  createdAt: number;
  expiresAt: number;
  /** When the setter last held the ear, for the orphan bound. */
  setterSeenAt: number;
  /** Occurrences written so far. */
  generation: number;
  state: ScheduleState;
  endedAt: number | null;
  endReason: string | null;
  /**
   * A pull target's Codex thread it was set on (#233): the setter's most recently tied
   * thread. Null on a pushed ear, for a setter not yet tied, and for a schedule set before
   * the column existed.
   */
  thread: string | null;
  /**
   * An after-turn wake's offset (#263): due this long after the setter's next Stop report.
   * Null for every other schedule.
   */
  afterTurnMs: number | null;
  /** The Stop report that armed an after-turn wake; null until then (unarmed). */
  armedAt: number | null;
  /**
   * When an after-turn wake last went unarmed, if not at its creation: a snooze to "after
   * this turn" (#263) starts its 6 h window again from then. Null: from `createdAt`.
   */
  unarmedSince: number | null;
  /** frond-ear's record of the ask (JSON WakeProvenance, #263); null for one set before it. */
  prov: string | null;
  /** How many times its setter snoozed it (#263). */
  snoozes: number;
  /** Each snooze (JSON SnoozeEntry[]); null for none. */
  snoozeLog: string | null;
  /**
   * When an after-turn wake went unarmed, as a mark in the store's one order of asks and
   * Stop reports (`nextArmMark`); null for one stored before it. A Stop arms only what was
   * asked before it in that order, whatever the wall clock did in between.
   */
  armSeq: number | null;
  /**
   * How many times the session's activity after the Stop that armed it showed that Stop
   * hadn't ended the turn, putting it back to unarmed (#263). Bounded: see
   * AFTER_TURN_LIMITS.maxDeferrals.
   */
  deferrals: number;
}

export type WakeKind = "tick" | "github" | "ended";

/** A promise's schedule: never handed to a successor (#232, #233). */
const PROMISE_SCHEDULE_IDS =
  "SELECT schedule_id FROM promises WHERE schedule_id IS NOT NULL";

export interface Wake {
  id: number;
  scheduleId: number;
  ear: string;
  setter: string;
  generation: number;
  kind: WakeKind;
  firstDue: number;
  latestDue: number;
  /** Due ticks this occurrence covers (1 for a watch's trigger or an ended notice). */
  ticks: number;
  /** The daemon's facts (JSON): a watch's observation, or why a schedule ended. */
  facts: string | null;
  createdAt: number;
  deliveredAt: number | null;
  deliveries: number;
  lastDeliveredAt: number | null;
  ackedAt: number | null;
}

export interface WakeDelivery {
  nonce: string;
  ear: string;
  sessionId: string;
  scheduleId: number;
  deliveredAt: number;
  /**
   * The push showed every owed occurrence of its schedule with an id up to this one, and
   * only those: a push always carries all that the schedule owes, and an occurrence
   * written later has a higher id. One row per push, however many it showed.
   */
  throughWakeId: number;
}

const SCHEDULE_COLUMNS = `id, ear, setter, kind, note, period_ms AS periodMs, first_due AS firstDue,
  next_due AS nextDue, target, cursor, failures, failing_since AS failingSince,
  created_at AS createdAt, expires_at AS expiresAt, setter_seen_at AS setterSeenAt,
  generation, state, ended_at AS endedAt, end_reason AS endReason, thread,
  after_turn_ms AS afterTurnMs, armed_at AS armedAt, unarmed_since AS unarmedSince, prov,
  snoozes, snooze_log AS snoozeLog, arm_seq AS armSeq, deferrals`;

const WAKE_COLUMNS = `id, schedule_id AS scheduleId, ear, setter, generation, kind,
  first_due AS firstDue, latest_due AS latestDue, ticks, facts, created_at AS createdAt,
  delivered_at AS deliveredAt, deliveries, last_delivered_at AS lastDeliveredAt,
  acked_at AS ackedAt`;

export const WAKE_SCHEMA = `
  CREATE TABLE IF NOT EXISTS schedules (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ear TEXT NOT NULL,
    setter TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('at', 'every', 'github')),
    note TEXT NOT NULL,
    period_ms INTEGER,
    first_due INTEGER,
    next_due INTEGER,
    target TEXT,
    cursor TEXT,
    failures INTEGER NOT NULL DEFAULT 0,
    failing_since INTEGER,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    setter_seen_at INTEGER NOT NULL,
    generation INTEGER NOT NULL DEFAULT 0,
    state TEXT NOT NULL DEFAULT 'active'
      CHECK (state IN ('active', 'done', 'cancelled', 'expired', 'orphaned', 'failed')),
    ended_at INTEGER,
    end_reason TEXT,
    thread TEXT,
    after_turn_ms INTEGER,
    armed_at INTEGER,
    unarmed_since INTEGER,
    prov TEXT,
    snoozes INTEGER NOT NULL DEFAULT 0,
    snooze_log TEXT,
    arm_seq INTEGER,
    deferrals INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS schedules_ear ON schedules (ear, state);
  CREATE TABLE IF NOT EXISTS arm_marks (id INTEGER PRIMARY KEY AUTOINCREMENT);
  CREATE TABLE IF NOT EXISTS pending_stops (
    ear TEXT NOT NULL,
    session TEXT NOT NULL,
    stop_at INTEGER,
    mark INTEGER,
    grace_until INTEGER,
    continued_at INTEGER,
    PRIMARY KEY (ear, session),
    CHECK ((mark IS NULL) = (stop_at IS NULL) AND (mark IS NULL) = (grace_until IS NULL)),
    CHECK (mark IS NOT NULL OR continued_at IS NOT NULL)
  );
  CREATE TABLE IF NOT EXISTS wakes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    schedule_id INTEGER NOT NULL,
    ear TEXT NOT NULL,
    setter TEXT NOT NULL,
    generation INTEGER NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('tick', 'github', 'ended')),
    first_due INTEGER NOT NULL,
    latest_due INTEGER NOT NULL,
    ticks INTEGER NOT NULL DEFAULT 1,
    facts TEXT,
    created_at INTEGER NOT NULL,
    delivered_at INTEGER,
    deliveries INTEGER NOT NULL DEFAULT 0,
    last_delivered_at INTEGER,
    acked_at INTEGER,
    UNIQUE (schedule_id, generation)
  );
  CREATE INDEX IF NOT EXISTS wakes_owed ON wakes (ear, acked_at);
  CREATE TABLE IF NOT EXISTS wake_deliveries (
    nonce TEXT PRIMARY KEY,
    ear TEXT NOT NULL,
    session_id TEXT NOT NULL,
    schedule_id INTEGER NOT NULL,
    delivered_at INTEGER NOT NULL,
    through_wake_id INTEGER NOT NULL DEFAULT 0
  );
`;

/** What one due step of a trigger does, in one transaction with its occurrence. */
export type ScheduleAdvance =
  | { next: number }
  | { end: Exclude<ScheduleState, "active">; reason: string };

/**
 * One durable row per ear and session about a Stop not yet settled (#263 review): either a
 * Stop report waiting out its grace (`mark` and the rest set), or the pressure hook's
 * continuation that came before its seam report (`mark` null, `continuedAt` set).
 */
export interface PendingStop {
  ear: string;
  session: string;
  stopAt: number | null;
  mark: number | null;
  graceUntil: number | null;
  continuedAt: number | null;
}

const PENDING_STOP_COLUMNS = `ear, session, stop_at AS stopAt, mark, grace_until AS graceUntil,
  continued_at AS continuedAt`;

export class WakeStore {
  private readonly database: DatabaseSync;
  private readonly transaction: <T>(work: () => T) => T;

  public constructor(
    database: DatabaseSync,
    transaction: <T>(work: () => T) => T,
  ) {
    this.database = database;
    this.transaction = transaction;
    database.exec(WAKE_SCHEMA);
    // An earlier build of this branch kept one item row per occurrence per push (🍃 on
    // #114): fold each delivery's items into its range, then drop them.
    const columns = new Set(
      (
        database.prepare("PRAGMA table_info(wake_deliveries)").all() as Array<{
          name: string;
        }>
      ).map((column) => column.name),
    );
    if (!columns.has("through_wake_id")) {
      database.exec(
        "ALTER TABLE wake_deliveries ADD COLUMN through_wake_id INTEGER NOT NULL DEFAULT 0",
      );
    }
    // A pull target's schedule records the Codex thread it was set on (#233). One already
    // stored can't say, so it stays null: unstamped, under #232's rule.
    const scheduleColumns = new Set(
      (
        database.prepare("PRAGMA table_info(schedules)").all() as Array<{
          name: string;
        }>
      ).map((column) => column.name),
    );
    if (!scheduleColumns.has("thread")) {
      database.exec("ALTER TABLE schedules ADD COLUMN thread TEXT");
    }
    // An after-turn wake (#263) keeps its offset and the Stop that armed it. A schedule
    // stored before the columns has neither: it has a due time of its own.
    if (!scheduleColumns.has("after_turn_ms")) {
      database.exec("ALTER TABLE schedules ADD COLUMN after_turn_ms INTEGER");
    }
    if (!scheduleColumns.has("armed_at")) {
      database.exec("ALTER TABLE schedules ADD COLUMN armed_at INTEGER");
    }
    // Provenance and snoozes (#263). A schedule stored before them has no record of its ask
    // (its wake says so) and was never snoozed.
    for (const [column, type] of [
      ["unarmed_since", "INTEGER"],
      ["prov", "TEXT"],
      ["snoozes", "INTEGER NOT NULL DEFAULT 0"],
      ["snooze_log", "TEXT"],
      // Its place in the order of asks and Stop reports (#263 review), from arm_marks.
      ["arm_seq", "INTEGER"],
      // Times activity after its Stop put an armed after-turn wake back to unarmed (#263).
      ["deferrals", "INTEGER NOT NULL DEFAULT 0"],
    ] as const) {
      if (!scheduleColumns.has(column)) {
        database.exec(`ALTER TABLE schedules ADD COLUMN ${column} ${type}`);
      }
    }
    const items = database
      .prepare(
        "SELECT 1 AS hit FROM sqlite_master WHERE type = 'table' AND name = 'wake_delivery_items'",
      )
      .get();
    if (items !== undefined) {
      transaction(() => {
        database.exec(`
          UPDATE wake_deliveries SET through_wake_id = COALESCE((
            SELECT MAX(wake_id) FROM wake_delivery_items i
             WHERE i.nonce = wake_deliveries.nonce), 0)
           WHERE through_wake_id = 0;
          DROP TABLE wake_delivery_items;
        `);
      });
    }
  }

  public addSchedule(schedule: {
    ear: string;
    setter: string;
    kind: ScheduleKind;
    note: string;
    periodMs: number | null;
    firstDue: number | null;
    nextDue: number | null;
    target: string | null;
    cursor: string | null;
    createdAt: number;
    expiresAt: number;
    /** A pull target's thread it was set on (#233); omitted or null for none. */
    thread?: string | null;
    /** An after-turn wake's offset (#263), stored unarmed; omitted or null for none. */
    afterTurnMs?: number | null;
    /** The record of the ask (JSON WakeProvenance, #263); omitted or null for none. */
    prov?: string | null;
  }): number {
    const result = this.database
      .prepare(
        `INSERT INTO schedules (ear, setter, kind, note, period_ms, first_due, next_due, target,
           cursor, created_at, expires_at, setter_seen_at, thread, after_turn_ms, prov, arm_seq)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        schedule.ear,
        schedule.setter,
        schedule.kind,
        schedule.note,
        schedule.periodMs,
        schedule.firstDue,
        schedule.nextDue,
        schedule.target,
        schedule.cursor,
        schedule.createdAt,
        schedule.expiresAt,
        schedule.createdAt,
        schedule.thread ?? null,
        schedule.afterTurnMs ?? null,
        schedule.prov ?? null,
        schedule.afterTurnMs === undefined || schedule.afterTurnMs === null
          ? null
          : this.nextArmMark(),
      );
    return Number(result.lastInsertRowid);
  }

  /**
   * The next mark in the store's one order of asks and Stop reports (#263 review): strictly
   * greater than every mark before it, across restarts and whatever the wall clock does
   * (AUTOINCREMENT never reuses an id). An unarmed after-turn wake takes one when it is
   * asked (or snoozed to after the turn), a Stop report takes one when it arrives, and the
   * Stop arms only wakes whose mark is lower than its own.
   */
  public nextArmMark(): number {
    const result = this.database
      .prepare("INSERT INTO arm_marks DEFAULT VALUES")
      .run();
    const mark = Number(result.lastInsertRowid);
    this.database.prepare("DELETE FROM arm_marks WHERE id < ?").run(mark);
    return mark;
  }

  public pendingStop(ear: string, session: string): PendingStop | undefined {
    return this.database
      .prepare(
        `SELECT ${PENDING_STOP_COLUMNS} FROM pending_stops WHERE ear = ? AND session = ?`,
      )
      .get(ear, session) as PendingStop | undefined;
  }

  public pendingStops(): PendingStop[] {
    return this.database
      .prepare(
        `SELECT ${PENDING_STOP_COLUMNS} FROM pending_stops ORDER BY ear, session`,
      )
      .all() as unknown as PendingStop[];
  }

  /** A Stop report waiting out its grace, kept when it arrives (replacing any row). */
  public holdStop(
    ear: string,
    session: string,
    stopAt: number,
    mark: number,
    graceUntil: number,
  ): void {
    this.database
      .prepare(
        `INSERT OR REPLACE INTO pending_stops (ear, session, stop_at, mark, grace_until, continued_at)
         VALUES (?, ?, ?, ?, ?, NULL)`,
      )
      .run(ear, session, stopAt, mark, graceUntil);
  }

  /** The pressure hook's continuation before its seam report: kept, replacing any row. */
  public holdContinuation(ear: string, session: string, at: number): void {
    this.database
      .prepare(
        `INSERT OR REPLACE INTO pending_stops (ear, session, stop_at, mark, grace_until, continued_at)
         VALUES (?, ?, NULL, NULL, NULL, ?)`,
      )
      .run(ear, session, at);
  }

  public dropPendingStop(ear: string, session: string): void {
    this.database
      .prepare("DELETE FROM pending_stops WHERE ear = ? AND session = ?")
      .run(ear, session);
  }

  /** Continuations with no seam report by `before`: too old to drop any Stop. */
  public dropContinuationsBefore(before: number): void {
    this.database
      .prepare(
        "DELETE FROM pending_stops WHERE mark IS NULL AND continued_at < ?",
      )
      .run(before);
  }

  /** Whether `setter` holds any unarmed after-turn wake on the ear: a Stop would arm it. */
  public hasUnarmed(ear: string, setter: string): boolean {
    return (
      this.database
        .prepare(
          `SELECT 1 AS hit FROM schedules WHERE ear = ? AND setter = ? AND state = 'active'
             AND after_turn_ms IS NOT NULL AND armed_at IS NULL LIMIT 1`,
        )
        .get(ear, setter) !== undefined
    );
  }

  /**
   * A snooze (#263): the schedule's owed occurrences are settled (the setter saw them and
   * said "not yet"), and the same schedule, its note and its record of the ask kept, comes
   * due again: at `until`, or unarmed until the setter's next Stop report (`afterTurn`,
   * offset 0, its 6 h window counted from now). The count and the log grow by one. One
   * transaction. Returns the occurrence ids settled.
   */
  public snooze(
    id: number,
    throughWakeId: number,
    when: { until: number } | { afterTurn: true },
    entry: string,
    now: number,
  ): number[] {
    return this.transaction(() => {
      const owed = (
        this.database
          .prepare(
            "SELECT id FROM wakes WHERE schedule_id = ? AND acked_at IS NULL ORDER BY id",
          )
          .all(id) as Array<{ id: number }>
      ).map((row) => row.id);
      // Only what the delivery showed is settled (#263 review): a newer occurrence the
      // setter hasn't read refuses the snooze, as an old nonce never settles a newer one.
      if (owed.some((wakeId) => wakeId > throughWakeId)) {
        throw new Error(
          `a newer wake of schedule ${id} is owed; read it first (schedules, owed: true). Nothing changed`,
        );
      }
      const settled = owed.filter((wakeId) => wakeId <= throughWakeId);
      if (settled.length === 0) {
        throw new Error(
          `schedule ${id} has no wake owed to snooze from that delivery; nothing changed`,
        );
      }
      this.database
        .prepare(
          "UPDATE wakes SET acked_at = ? WHERE schedule_id = ? AND acked_at IS NULL AND id <= ?",
        )
        .run(now, id, throughWakeId);
      const after = "afterTurn" in when;
      const result = this.database
        .prepare(
          `UPDATE schedules SET state = 'active', ended_at = NULL, end_reason = NULL,
             next_due = ?,
             after_turn_ms = CASE WHEN ? THEN 0 ELSE after_turn_ms END,
             armed_at = CASE WHEN ? THEN NULL ELSE armed_at END,
             unarmed_since = CASE WHEN ? THEN ? ELSE unarmed_since END,
             arm_seq = CASE WHEN ? THEN ? ELSE arm_seq END,
             snoozes = snoozes + 1,
             snooze_log = json_insert(COALESCE(snooze_log, '[]'), '$[#]', json(?)),
             setter_seen_at = MAX(setter_seen_at, ?)
           WHERE id = ? AND kind = 'at'`,
        )
        .run(
          after ? null : when.until,
          after ? 1 : 0,
          after ? 1 : 0,
          after ? 1 : 0,
          now,
          after ? 1 : 0,
          after ? this.nextArmMark() : null,
          entry,
          now,
          id,
        );
      if (Number(result.changes) !== 1) {
        throw new Error(`schedule ${id} can't be snoozed; nothing changed`);
      }
      return settled;
    });
  }

  /**
   * The setter's Stop report, arriving at `stopAt` with mark `stopMark` (#263): every
   * active, unarmed after-turn wake it set on the ear before that mark (`nextArmMark`: the
   * order of asks and Stops, not the wall clock), and within `armWindowMs` of `stopAt`, is
   * armed: due at `stopAt` plus its offset. Another session's wakes, one asked after the
   * report, and one past its window (it ends expired-unarmed instead) are untouched. The
   * caller holds the transaction. Returns the schedule ids armed.
   */
  public armAfterTurn(
    ear: string,
    setter: string,
    stopAt: number,
    stopMark: number,
    armWindowMs: number,
  ): number[] {
    const ids = (
      this.database
        .prepare(
          `SELECT id FROM schedules
            WHERE ear = ? AND setter = ? AND state = 'active'
              AND after_turn_ms IS NOT NULL AND armed_at IS NULL
              AND COALESCE(arm_seq, 0) < ?
              AND COALESCE(unarmed_since, created_at) + ? > ?
            ORDER BY id`,
        )
        .all(ear, setter, stopMark, armWindowMs, stopAt) as Array<{
        id: number;
      }>
    ).map((row) => row.id);
    if (ids.length === 0) {
      return [];
    }
    this.database
      .prepare(
        `UPDATE schedules SET armed_at = ?, first_due = ? + after_turn_ms,
           next_due = ? + after_turn_ms
          WHERE id IN (${ids.join(",")})`,
      )
      .run(stopAt, stopAt, stopAt);
    return ids;
  }

  /**
   * The session was active again after the Stop at `stopAt` (#263): that Stop didn't end
   * its turn after all (another plugin's Stop hook continued it). Of `ids`, the ones that
   * Stop armed and that haven't fired go back to unarmed, for the session's next Stop;
   * each at most `maxDeferrals` times, after which it stays armed. Its 6 h arm window starts
   * again at `now`, so a put-back never ends it expired-unarmed sooner than a fresh ask
   * would. The caller holds the transaction. Returns the ids put back.
   */
  public unarmAfterTurn(
    ear: string,
    setter: string,
    ids: readonly number[],
    stopAt: number,
    maxDeferrals: number,
    now: number,
  ): number[] {
    if (ids.length === 0) {
      return [];
    }
    const back = (
      this.database
        .prepare(
          `SELECT id FROM schedules
            WHERE id IN (${ids.map(() => "?").join(",")}) AND ear = ? AND setter = ?
              AND state = 'active' AND after_turn_ms IS NOT NULL AND armed_at = ?
              AND deferrals < ?
            ORDER BY id`,
        )
        .all(...ids, ear, setter, stopAt, maxDeferrals) as Array<{ id: number }>
    ).map((row) => row.id);
    if (back.length > 0) {
      this.database
        .prepare(
          `UPDATE schedules SET armed_at = NULL, first_due = NULL, next_due = NULL,
             deferrals = deferrals + 1, unarmed_since = ?
            WHERE id IN (${back.join(",")})`,
        )
        .run(now);
    }
    return back;
  }

  public schedule(id: number): Schedule | undefined {
    return this.database
      .prepare(`SELECT ${SCHEDULE_COLUMNS} FROM schedules WHERE id = ?`)
      .get(id) as Schedule | undefined;
  }

  /** Every schedule the ear holds, ended ones included, oldest first. */
  public schedules(ear: string): Schedule[] {
    return this.database
      .prepare(
        `SELECT ${SCHEDULE_COLUMNS} FROM schedules WHERE ear = ? ORDER BY id`,
      )
      .all(ear) as unknown as Schedule[];
  }

  /** Active schedules and watches of every ear, soonest first. */
  public active(): Schedule[] {
    return this.database
      .prepare(
        `SELECT ${SCHEDULE_COLUMNS} FROM schedules WHERE state = 'active'
          ORDER BY next_due, id`,
      )
      .all() as unknown as Schedule[];
  }

  /**
   * A pull target's thread, tied to a new holder of the ear (frond-ear#229): Codex restarts
   * its MCP server around a compaction and the new shim mints a new id, so what the thread's
   * earlier holder set moves to the new one, as its letters do: its active schedules, its
   * unsettled wakes, and any ended schedule such a wake belongs to (a fired one-shot), so the
   * successor can list and read what it is owed (🪨 🕯 🌫 on #232). A promise's schedule stays: a promise is never handed to a successor.
   * Returns how many of each moved.
   */
  public reownSetter(
    ear: string,
    from: string,
    to: string,
    now: number,
    after: number,
    inherited: readonly number[],
  ): { schedules: number[]; wakes: number } {
    // Only unstamped schedules set strictly after `after`, and only wakes of those schedules,
    // judged by the schedule's own creation, never the wake's: an older schedule firing later
    // is still older work (#232, 🌻 🌫). A tie on the clock is no order. A schedule stamped
    // with its thread moves by that stamp alone (reownThread, #233).
    return this.transaction(() => {
      const known = inherited.filter((id) => Number.isSafeInteger(id));
      const moving = `SELECT id FROM schedules
         WHERE ear = ? AND setter = ? AND thread IS NULL
           AND (created_at > ? OR id IN (${known.length > 0 ? known.join(",") : "NULL"}))
           AND id NOT IN (${PROMISE_SCHEDULE_IDS})
           AND (state = 'active' OR id IN (
             SELECT schedule_id FROM wakes
              WHERE ear = ? AND setter = ? AND acked_at IS NULL))`;
      const ids = (
        this.database
          .prepare(moving)
          .all(ear, from, after, ear, from) as Array<{ id: number }>
      ).map((row) => row.id);
      if (ids.length === 0) {
        return { schedules: [], wakes: 0 };
      }
      const list = ids.join(",");
      this.database
        .prepare(
          `UPDATE schedules SET setter = ?, setter_seen_at = MAX(setter_seen_at, ?)
            WHERE id IN (${list})`,
        )
        .run(to, now);
      const wakes = this.database
        .prepare(
          `UPDATE wakes SET setter = ?
            WHERE ear = ? AND setter = ? AND acked_at IS NULL
              AND schedule_id IN (${list})`,
        )
        .run(to, ear, from);
      return { schedules: ids, wakes: Number(wakes.changes) };
    });
  }

  /**
   * A pull target's thread, tied to holder `to` (#233): every schedule stamped with that
   * thread that another session set moves to `to`, whether or not that session served other
   * threads or is still in the record, as reownSetter moves them: its active schedules, its
   * unsettled wakes, and any ended schedule such a wake belongs to. A promise's schedule
   * stays. Returns the schedule ids moved and how many wakes moved with them.
   */
  public reownThread(
    ear: string,
    thread: string,
    to: string,
    now: number,
  ): { schedules: number[]; wakes: number } {
    return this.transaction(() => {
      const ids = (
        this.database
          .prepare(
            `SELECT id FROM schedules
              WHERE ear = ? AND thread = ? AND setter <> ?
                AND id NOT IN (${PROMISE_SCHEDULE_IDS})
                AND (state = 'active' OR id IN (
                  SELECT schedule_id FROM wakes
                   WHERE ear = ? AND setter <> ? AND acked_at IS NULL))`,
          )
          .all(ear, thread, to, ear, to) as Array<{ id: number }>
      ).map((row) => row.id);
      if (ids.length === 0) {
        return { schedules: [], wakes: 0 };
      }
      const list = ids.join(",");
      // Each wake still belongs to its schedule's setter; the moved schedules' setters are
      // all other than `to`, so their unsettled wakes are exactly these.
      const wakes = this.database
        .prepare(
          `UPDATE wakes SET setter = ?
            WHERE ear = ? AND setter <> ? AND acked_at IS NULL
              AND schedule_id IN (${list})`,
        )
        .run(to, ear, to);
      this.database
        .prepare(
          `UPDATE schedules SET setter = ?, setter_seen_at = MAX(setter_seen_at, ?)
            WHERE id IN (${list})`,
        )
        .run(to, now);
      return { schedules: ids, wakes: Number(wakes.changes) };
    });
  }

  /** The setter held the ear at `now`: its schedules aren't orphaned. */
  public touchSetter(ear: string, setter: string, now: number): void {
    this.database
      .prepare(
        `UPDATE schedules SET setter_seen_at = MAX(setter_seen_at, ?)
          WHERE ear = ? AND setter = ? AND state = 'active'`,
      )
      .run(now, ear, setter);
  }

  /**
   * Due ticks of a time schedule: they join the schedule's open occurrence (one never
   * delivered or settled), or open the next generation, and the schedule advances or
   * ends, all in one transaction. Ending with an `ended` notice writes that too.
   */
  public recordTicks(
    schedule: Schedule,
    ticks: { firstDue: number; latestDue: number; count: number } | null,
    advance: ScheduleAdvance,
    now: number,
    notice?: { facts: string },
  ): void {
    this.transaction(() => {
      let generation = this.generation(schedule.id);
      if (ticks && ticks.count > 0) {
        const open = this.database
          .prepare(
            `SELECT id FROM wakes WHERE schedule_id = ? AND kind = 'tick'
               AND delivered_at IS NULL AND acked_at IS NULL
             ORDER BY generation DESC LIMIT 1`,
          )
          .get(schedule.id) as { id: number } | undefined;
        if (open) {
          this.database
            .prepare(
              `UPDATE wakes SET latest_due = MAX(latest_due, ?), ticks = ticks + ? WHERE id = ?`,
            )
            .run(ticks.latestDue, ticks.count, open.id);
        } else {
          generation += 1;
          this.insertWake(schedule, generation, "tick", {
            firstDue: ticks.firstDue,
            latestDue: ticks.latestDue,
            ticks: ticks.count,
            facts: null,
            now,
          });
        }
      }
      if ("end" in advance && notice) {
        generation += 1;
        this.insertWake(schedule, generation, "ended", {
          firstDue: now,
          latestDue: now,
          ticks: 0,
          facts: notice.facts,
          now,
        });
      }
      this.advance(schedule.id, generation, advance, now);
    });
  }

  /**
   * A watch's trigger or terminal failure: its occurrence and its retirement, in one
   * transaction, with the cursor that observed it.
   */
  public recordWatch(
    schedule: Schedule,
    kind: "github" | "ended",
    facts: string,
    cursor: string | null,
    advance: ScheduleAdvance,
    now: number,
  ): number {
    return this.transaction(() => {
      const generation = this.generation(schedule.id) + 1;
      const id = this.insertWake(schedule, generation, kind, {
        firstDue: now,
        latestDue: now,
        ticks: kind === "github" ? 1 : 0,
        facts,
        now,
      });
      if (cursor !== null) {
        this.database
          .prepare("UPDATE schedules SET cursor = ? WHERE id = ?")
          .run(cursor, schedule.id);
      }
      this.advance(schedule.id, generation, advance, now);
      return id;
    });
  }

  /**
   * One occurrence a caller decides on (a promise's fire or its terminal receipt, #205):
   * written with its facts, the schedule advanced or ended (`advance`, or left as it is
   * when null), and `linked` run, in one transaction. `linked` throwing undoes all of it.
   */
  public recordOccurrence(
    schedule: Schedule,
    kind: "tick" | "ended",
    facts: string,
    advance: ScheduleAdvance | null,
    now: number,
    linked: () => void,
  ): number {
    return this.transaction(() => {
      const generation = this.generation(schedule.id) + 1;
      const id = this.insertWake(schedule, generation, kind, {
        firstDue: now,
        latestDue: now,
        ticks: kind === "tick" ? 1 : 0,
        facts,
        now,
      });
      if (advance !== null) {
        this.advance(schedule.id, generation, advance, now);
      } else {
        this.database
          .prepare("UPDATE schedules SET generation = ? WHERE id = ?")
          .run(generation, schedule.id);
      }
      linked();
      return id;
    });
  }

  /** A watch's poll changed nothing that wakes: its cursor, next poll and failure count. */
  public updateWatch(
    id: number,
    fields: {
      cursor: string | null;
      nextDue: number;
      failures: number;
      failingSince: number | null;
    },
  ): void {
    this.database
      .prepare(
        `UPDATE schedules SET cursor = COALESCE(?, cursor), next_due = ?, failures = ?,
           failing_since = ? WHERE id = ? AND state = 'active'`,
      )
      .run(
        fields.cursor,
        fields.nextDue,
        fields.failures,
        fields.failingSince,
        id,
      );
  }

  private generation(scheduleId: number): number {
    const row = this.database
      .prepare("SELECT generation FROM schedules WHERE id = ?")
      .get(scheduleId) as { generation: number } | undefined;
    return row?.generation ?? 0;
  }

  private insertWake(
    schedule: Schedule,
    generation: number,
    kind: WakeKind,
    fields: {
      firstDue: number;
      latestDue: number;
      ticks: number;
      facts: string | null;
      now: number;
    },
  ): number {
    const result = this.database
      .prepare(
        `INSERT INTO wakes (schedule_id, ear, setter, generation, kind, first_due, latest_due,
           ticks, facts, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        schedule.id,
        schedule.ear,
        schedule.setter,
        generation,
        kind,
        fields.firstDue,
        fields.latestDue,
        fields.ticks,
        fields.facts,
        fields.now,
      );
    return Number(result.lastInsertRowid);
  }

  private advance(
    id: number,
    generation: number,
    advance: ScheduleAdvance,
    now: number,
  ): void {
    if ("next" in advance) {
      this.database
        .prepare(
          "UPDATE schedules SET next_due = ?, generation = ? WHERE id = ? AND state = 'active'",
        )
        .run(advance.next, generation, id);
      return;
    }
    this.database
      .prepare(
        `UPDATE schedules SET next_due = NULL, generation = ?, state = ?, ended_at = ?,
           end_reason = ? WHERE id = ? AND state = 'active'`,
      )
      .run(generation, advance.end, now, advance.reason, id);
  }

  /** Ends an active schedule with no occurrence: a cancel. Returns whether it was active. */
  public end(
    id: number,
    state: Exclude<ScheduleState, "active">,
    reason: string,
    now: number,
  ): boolean {
    const result = this.database
      .prepare(
        `UPDATE schedules SET next_due = NULL, state = ?, ended_at = ?, end_reason = ?
          WHERE id = ? AND state = 'active'`,
      )
      .run(state, now, reason, id);
    return Number(result.changes) > 0;
  }

  /** Every unsettled occurrence of the ear, whoever it is owed to, oldest first. */
  public owed(ear: string): Wake[] {
    return this.database
      .prepare(
        `SELECT ${WAKE_COLUMNS} FROM wakes WHERE ear = ? AND acked_at IS NULL
          ORDER BY schedule_id, generation`,
      )
      .all(ear) as unknown as Wake[];
  }

  public wakesOf(scheduleId: number): Wake[] {
    return this.database
      .prepare(
        `SELECT ${WAKE_COLUMNS} FROM wakes WHERE schedule_id = ? ORDER BY generation`,
      )
      .all(scheduleId) as unknown as Wake[];
  }

  /**
   * One push of every owed occurrence of a schedule, through `throughWakeId`, to
   * `sessionId` under `nonce`. The first delivery freezes each occurrence: later ticks
   * open a new one.
   */
  public deliver(delivery: Omit<WakeDelivery, "deliveredAt">, now: number) {
    this.transaction(() => {
      this.database
        .prepare(
          `INSERT INTO wake_deliveries (nonce, ear, session_id, schedule_id, delivered_at,
             through_wake_id)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          delivery.nonce,
          delivery.ear,
          delivery.sessionId,
          delivery.scheduleId,
          now,
          delivery.throughWakeId,
        );
      this.database
        .prepare(
          `UPDATE wakes SET delivered_at = COALESCE(delivered_at, ?), deliveries = deliveries + 1,
             last_delivered_at = ?
           WHERE schedule_id = ? AND id <= ? AND acked_at IS NULL`,
        )
        .run(now, now, delivery.scheduleId, delivery.throughWakeId);
    });
  }

  /** The latest delivery of `scheduleId` to `sessionId`: the most it was shown. */
  public latestDelivery(
    ear: string,
    scheduleId: number,
    sessionId: string,
  ): WakeDelivery | undefined {
    return this.database
      .prepare(
        `SELECT nonce, ear, session_id AS sessionId, schedule_id AS scheduleId,
                delivered_at AS deliveredAt, through_wake_id AS throughWakeId
           FROM wake_deliveries WHERE ear = ? AND schedule_id = ? AND session_id = ?
          ORDER BY through_wake_id DESC, delivered_at DESC LIMIT 1`,
      )
      .get(ear, scheduleId, sessionId) as WakeDelivery | undefined;
  }

  public delivery(ear: string, nonce: string): WakeDelivery | undefined {
    return this.database
      .prepare(
        `SELECT nonce, ear, session_id AS sessionId, schedule_id AS scheduleId,
                delivered_at AS deliveredAt, through_wake_id AS throughWakeId
           FROM wake_deliveries WHERE ear = ? AND nonce = ?`,
      )
      .get(ear, nonce) as WakeDelivery | undefined;
  }

  /**
   * Settles the occurrences delivery `nonce` showed and nothing else. Returns their ids.
   * `linked` runs in the same transaction (a promise's verdict, #205); throwing undoes both.
   */
  public ack(nonce: string, now: number, linked?: () => void): number[] {
    return this.transaction(() => {
      const delivery = this.database
        .prepare(
          `SELECT schedule_id AS scheduleId, through_wake_id AS through
             FROM wake_deliveries WHERE nonce = ?`,
        )
        .get(nonce) as { scheduleId: number; through: number } | undefined;
      if (!delivery) {
        return [];
      }
      // Only occurrences that existed at the push: those written later have higher ids,
      // and one never delivered before this push can't be under its range.
      const ids = (
        this.database
          .prepare(
            `SELECT id FROM wakes WHERE schedule_id = ? AND id <= ? AND acked_at IS NULL
               AND delivered_at IS NOT NULL ORDER BY id`,
          )
          .all(delivery.scheduleId, delivery.through) as Array<{ id: number }>
      ).map((row) => row.id);
      this.database
        .prepare(
          `UPDATE wakes SET acked_at = ? WHERE schedule_id = ? AND id <= ?
             AND acked_at IS NULL AND delivered_at IS NOT NULL`,
        )
        .run(now, delivery.scheduleId, delivery.through);
      linked?.();
      return ids;
    });
  }

  public lastDeliveredAt(ear: string): number | null {
    const row = this.database
      .prepare("SELECT MAX(last_delivered_at) AS at FROM wakes WHERE ear = ?")
      .get(ear) as { at: number | null };
    return row.at;
  }

  public lastAckedAt(ear: string): number | null {
    const row = this.database
      .prepare("SELECT MAX(acked_at) AS at FROM wakes WHERE ear = ?")
      .get(ear) as { at: number | null };
    return row.at;
  }

  /**
   * Forgets settled occurrences after `keepSettledMs`, unsettled ones after `owedKeepMs`
   * (returned, for the visible counter: never silently), ended schedules with nothing
   * left owed after `keepEndedMs`, and deliveries naming nothing left.
   */
  public prune(
    now: number,
    limits: { keepSettledMs: number; owedKeepMs: number; keepEndedMs: number },
  ): { droppedUnacked: Wake[] } {
    return this.transaction(() => {
      const droppedUnacked = this.database
        .prepare(
          `SELECT ${WAKE_COLUMNS} FROM wakes WHERE acked_at IS NULL AND created_at <= ?`,
        )
        .all(now - limits.owedKeepMs) as unknown as Wake[];
      this.database
        .prepare(
          `DELETE FROM wakes WHERE (acked_at IS NOT NULL AND acked_at <= ?)
              OR (acked_at IS NULL AND created_at <= ?)`,
        )
        .run(now - limits.keepSettledMs, now - limits.owedKeepMs);
      this.database
        .prepare(
          `DELETE FROM schedules WHERE state <> 'active' AND ended_at <= ?
              AND NOT EXISTS (SELECT 1 FROM wakes WHERE wakes.schedule_id = schedules.id)`,
        )
        .run(now - limits.keepEndedMs);
      this.database.exec(
        `DELETE FROM wake_deliveries
          WHERE NOT EXISTS (SELECT 1 FROM wakes w
            WHERE w.schedule_id = wake_deliveries.schedule_id
              AND w.id <= wake_deliveries.through_wake_id);`,
      );
      return { droppedUnacked };
    });
  }
}
