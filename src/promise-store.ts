/**
 * The promise ledger (#205): one row per promise, linking a letter (its reason, body and
 * assumed claims) to a one-shot `at` schedule (its trigger) in the existing ledgers.
 * Nothing here is a second store of letters or wakes: the text lives in `letters`, the
 * trigger in `schedules`, each delivery and ack in `wakes` and `wake_deliveries`. This
 * table holds only what a promise adds: who owns it, its idempotency key and payload
 * hash, its settle specs and their observations, its chain and bounds, and its state.
 *
 * The rules that must hold whatever code calls this are in the schema itself:
 * - (ear, owner, idem_key) is unique, and the payload columns can never be updated
 *   (dedupe, not mutation);
 * - a terminal state is final, and `wanted` is set exactly when the owner settled or
 *   dropped it (election, not implication: expiry can't record a drop);
 * - a live promise never passes its chain's bounds, and one promise is continued at most
 *   once (one bounded next look per chain);
 * - a promise's trigger is a one-shot `at` schedule;
 * - a live promise's letter can't be changed or deleted through the letters table.
 */
import type { DatabaseSync } from "node:sqlite";

import type { ScheduleAdvance, Schedule, WakeStore } from "./wake-store.ts";

export type PromiseState =
  | "pending"
  | "fired"
  | "settled"
  | "dropped"
  | "orphaned"
  | "cancelled"
  | "expired-unsettled"
  | "bound-reached";

export const LIVE_STATES: readonly PromiseState[] = ["pending", "fired"];

export type Wanted = "keep" | "drop" | "revise";

export interface PromiseRow {
  id: number;
  ear: string;
  /** The pinned session it belongs to: the only one shown it, and the only one that settles or drops it. */
  owner: string;
  /** The session that wrote it. The prototype has no offers, so it is always the owner. */
  issuer: string;
  idemKey: string;
  payloadHash: string;
  revision: number;
  letterId: number | null;
  scheduleId: number | null;
  proposedFirstAct: string | null;
  /** JSON: the parsed lines (claim, evidence, settle spec). */
  lines: string;
  /** JSON: one observation per line, read at issue. */
  baseline: string;
  /** JSON: one result per line, read when it fired. */
  observed: string | null;
  dueAt: number | null;
  expiresAt: number;
  /** The chain's first promise; null for a first promise (its own id). */
  chainId: number | null;
  hop: number;
  maxChain: number;
  maxCost: number;
  /** Evidence reads the chain has spent, this promise's included. */
  chainCost: number;
  continues: number | null;
  state: PromiseState;
  wanted: Wanted | null;
  verdictNote: string | null;
  createdAt: number;
  firedAt: number | null;
  endedAt: number | null;
  endReason: string | null;
}

const COLUMNS = `id, ear, owner, issuer, idem_key AS idemKey, payload_hash AS payloadHash,
  revision, letter_id AS letterId, schedule_id AS scheduleId,
  proposed_first_act AS proposedFirstAct, lines, baseline, observed, due_at AS dueAt,
  expires_at AS expiresAt, chain_id AS chainId, hop, max_chain AS maxChain,
  max_cost AS maxCost, chain_cost AS chainCost, continues, state, wanted,
  verdict_note AS verdictNote, created_at AS createdAt, fired_at AS firedAt,
  ended_at AS endedAt, end_reason AS endReason`;

export const PROMISE_SCHEMA = `
  CREATE TABLE IF NOT EXISTS promises (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ear TEXT NOT NULL,
    owner TEXT NOT NULL,
    issuer TEXT NOT NULL,
    idem_key TEXT NOT NULL,
    payload_hash TEXT NOT NULL,
    revision INTEGER NOT NULL DEFAULT 1,
    letter_id INTEGER UNIQUE,
    schedule_id INTEGER UNIQUE,
    proposed_first_act TEXT,
    lines TEXT NOT NULL,
    baseline TEXT NOT NULL,
    observed TEXT,
    due_at INTEGER,
    expires_at INTEGER NOT NULL,
    chain_id INTEGER,
    hop INTEGER NOT NULL CHECK (hop >= 1),
    max_chain INTEGER NOT NULL,
    max_cost INTEGER NOT NULL,
    chain_cost INTEGER NOT NULL,
    continues INTEGER UNIQUE,
    state TEXT NOT NULL CHECK (state IN ('pending', 'fired', 'settled', 'dropped',
      'orphaned', 'cancelled', 'expired-unsettled', 'bound-reached')),
    wanted TEXT CHECK (wanted IN ('keep', 'drop', 'revise')),
    verdict_note TEXT,
    created_at INTEGER NOT NULL,
    fired_at INTEGER,
    ended_at INTEGER,
    end_reason TEXT,
    UNIQUE (ear, owner, idem_key),
    CHECK ((wanted IS NULL) = (state NOT IN ('settled', 'dropped'))),
    CHECK (state = 'bound-reached' OR (hop <= max_chain AND chain_cost <= max_cost)),
    CHECK (state <> 'bound-reached' OR (letter_id IS NULL AND schedule_id IS NULL))
  );
  CREATE INDEX IF NOT EXISTS promises_live ON promises (state, ear);
  CREATE TRIGGER IF NOT EXISTS promises_payload_immutable
    BEFORE UPDATE OF ear, owner, issuer, idem_key, payload_hash, revision, letter_id,
      schedule_id, proposed_first_act, lines, baseline, due_at, expires_at, chain_id, hop,
      max_chain, max_cost, chain_cost, continues, created_at ON promises
    BEGIN
      SELECT RAISE(ABORT, 'a promise''s payload is immutable: dedupe, not mutation');
    END;
  CREATE TRIGGER IF NOT EXISTS promises_terminal_final
    BEFORE UPDATE OF state ON promises
    WHEN OLD.state NOT IN ('pending', 'fired')
      OR (OLD.state = 'fired' AND NEW.state = 'pending')
    BEGIN
      SELECT RAISE(ABORT, 'a promise''s terminal state is final');
    END;
  CREATE TRIGGER IF NOT EXISTS promises_one_shot
    BEFORE INSERT ON promises
    WHEN NEW.schedule_id IS NOT NULL
      AND (SELECT kind FROM schedules WHERE id = NEW.schedule_id) IS NOT 'at'
    BEGIN
      SELECT RAISE(ABORT, 'a promise''s trigger is a one-shot at schedule');
    END;
  CREATE TRIGGER IF NOT EXISTS promises_letter_fixed
    BEFORE UPDATE ON letters
    WHEN EXISTS (SELECT 1 FROM promises WHERE letter_id = OLD.id)
    BEGIN
      SELECT RAISE(ABORT, 'a promise''s letter is part of its payload');
    END;
  CREATE TRIGGER IF NOT EXISTS promises_letter_kept
    BEFORE DELETE ON letters
    WHEN EXISTS (SELECT 1 FROM promises WHERE letter_id = OLD.id)
    BEGIN
      SELECT RAISE(ABORT, 'a promise''s letter goes only with its promise');
    END;
`;

/** SQL: the letters a promise carries, which the letters tools never list, settle or drop. */
export const PROMISE_LETTER_IDS =
  "SELECT letter_id FROM promises WHERE letter_id IS NOT NULL";

/** SQL: the schedules that trigger a promise, likewise kept out of the letters/wakes exports. */
export const PROMISE_SCHEDULE_IDS =
  "SELECT schedule_id FROM promises WHERE schedule_id IS NOT NULL";

export type NewPromise = Omit<
  PromiseRow,
  | "id"
  | "revision"
  | "observed"
  | "wanted"
  | "verdictNote"
  | "firedAt"
  | "endedAt"
  | "endReason"
> & { endedAt?: number; endReason?: string };

export class PromiseStore {
  private readonly database: DatabaseSync;
  private readonly transaction: <T>(work: () => T) => T;
  private readonly wakes: WakeStore;

  public constructor(
    database: DatabaseSync,
    transaction: <T>(work: () => T) => T,
    wakes: WakeStore,
  ) {
    this.database = database;
    this.transaction = transaction;
    this.wakes = wakes;
    database.exec(PROMISE_SCHEMA);
  }

  /** Inserts one row; the caller holds the transaction (EventStore.issuePromise). */
  public insert(row: NewPromise): number {
    const result = this.database
      .prepare(
        `INSERT INTO promises (ear, owner, issuer, idem_key, payload_hash, letter_id,
           schedule_id, proposed_first_act, lines, baseline, due_at, expires_at, chain_id,
           hop, max_chain, max_cost, chain_cost, continues, state, created_at, ended_at,
           end_reason)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.ear,
        row.owner,
        row.issuer,
        row.idemKey,
        row.payloadHash,
        row.letterId,
        row.scheduleId,
        row.proposedFirstAct,
        row.lines,
        row.baseline,
        row.dueAt,
        row.expiresAt,
        row.chainId,
        row.hop,
        row.maxChain,
        row.maxCost,
        row.chainCost,
        row.continues,
        row.state,
        row.createdAt,
        row.endedAt ?? null,
        row.endReason ?? null,
      );
    return Number(result.lastInsertRowid);
  }

  public get(id: number): PromiseRow | undefined {
    return this.database
      .prepare(`SELECT ${COLUMNS} FROM promises WHERE id = ?`)
      .get(id) as PromiseRow | undefined;
  }

  public byKey(
    ear: string,
    owner: string,
    idemKey: string,
  ): PromiseRow | undefined {
    return this.database
      .prepare(
        `SELECT ${COLUMNS} FROM promises WHERE ear = ? AND owner = ? AND idem_key = ?`,
      )
      .get(ear, owner, idemKey) as PromiseRow | undefined;
  }

  public bySchedule(scheduleId: number): PromiseRow | undefined {
    return this.database
      .prepare(`SELECT ${COLUMNS} FROM promises WHERE schedule_id = ?`)
      .get(scheduleId) as PromiseRow | undefined;
  }

  public continuedBy(id: number): PromiseRow | undefined {
    return this.database
      .prepare(`SELECT ${COLUMNS} FROM promises WHERE continues = ?`)
      .get(id) as PromiseRow | undefined;
  }

  /** Every promise the ear holds, ended ones included, oldest first. */
  public all(ear: string): PromiseRow[] {
    return this.database
      .prepare(`SELECT ${COLUMNS} FROM promises WHERE ear = ? ORDER BY id`)
      .all(ear) as unknown as PromiseRow[];
  }

  /** Live promises of every ear. */
  public live(): PromiseRow[] {
    return this.database
      .prepare(
        `SELECT ${COLUMNS} FROM promises WHERE state IN ('pending', 'fired') ORDER BY id`,
      )
      .all() as unknown as PromiseRow[];
  }

  /** Schedule ids that carry a promise: the generic schedule steps leave them alone. */
  public scheduleIds(): Set<number> {
    return new Set(
      (
        this.database
          .prepare(
            "SELECT schedule_id AS id FROM promises WHERE schedule_id IS NOT NULL",
          )
          .all() as Array<{ id: number }>
      ).map((row) => row.id),
    );
  }

  /** A compare-and-set on state: throws when the row was not in `from`, so a caller's transaction undoes. */
  private move(
    id: number,
    from: readonly PromiseState[],
    fields: {
      state: PromiseState;
      now: number;
      reason?: string;
      observed?: string;
      wanted?: Wanted;
      note?: string | null;
    },
  ): void {
    const terminal = !LIVE_STATES.includes(fields.state);
    const result = this.database
      .prepare(
        `UPDATE promises SET state = ?,
           observed = COALESCE(?, observed),
           fired_at = CASE WHEN ? = 'fired' THEN ? ELSE fired_at END,
           ended_at = CASE WHEN ? THEN ? ELSE ended_at END,
           end_reason = COALESCE(?, end_reason),
           wanted = COALESCE(?, wanted),
           verdict_note = COALESCE(?, verdict_note)
         WHERE id = ? AND state IN (${from.map(() => "?").join(", ")})`,
      )
      .run(
        fields.state,
        fields.observed ?? null,
        fields.state,
        fields.now,
        terminal ? 1 : 0,
        fields.now,
        fields.reason ?? null,
        fields.wanted ?? null,
        fields.note ?? null,
        id,
        ...from,
      );
    if (Number(result.changes) !== 1) {
      throw new Error(
        `promise ${id} is no longer ${from.join(" or ")}; nothing changed`,
      );
    }
  }

  /** The trigger's occurrence, with the settle results, and the promise fired: one transaction. */
  public fire(
    promise: PromiseRow,
    schedule: Schedule,
    facts: string,
    observed: string,
    now: number,
  ): number {
    return this.wakes.recordOccurrence(
      schedule,
      "tick",
      facts,
      { end: "done", reason: "the promise fired" },
      now,
      () =>
        this.move(promise.id, ["pending"], {
          state: "fired",
          now,
          observed,
        }),
    );
  }

  /**
   * A terminal state frond-ear reaches by itself (orphaned, cancelled, expired-unsettled): a receipt
   * owed to the owner, the schedule ended if it was still active, and the state, in one
   * transaction. Never a verdict: `wanted` stays null (the schema refuses anything else).
   */
  public endWithReceipt(
    promise: PromiseRow,
    schedule: Schedule | undefined,
    state: "orphaned" | "cancelled" | "expired-unsettled",
    reason: string,
    facts: string,
    now: number,
  ): void {
    const move = () =>
      this.move(promise.id, LIVE_STATES, { state, now, reason });
    if (schedule === undefined) {
      this.transaction(move);
      return;
    }
    const advance: ScheduleAdvance | null =
      schedule.state === "active"
        ? {
            end:
              state === "orphaned"
                ? "orphaned"
                : state === "cancelled"
                  ? "cancelled"
                  : "expired",
            reason,
          }
        : null;
    this.wakes.recordOccurrence(schedule, "ended", facts, advance, now, move);
  }

  /** The owner drops a live promise: its trigger is cancelled; what it already owes stays owed. */
  public drop(promise: PromiseRow, note: string | null, now: number): void {
    this.transaction(() => {
      this.move(promise.id, LIVE_STATES, {
        state: "dropped",
        now,
        reason: "dropped by its owner",
        wanted: "drop",
        note,
      });
      if (promise.scheduleId !== null) {
        this.wakes.end(promise.scheduleId, "cancelled", "promise dropped", now);
      }
    });
  }

  /**
   * The owner's verdict on a fired promise, made on delivery `nonce`: that delivery's
   * occurrences are acked and the verdict recorded, in one transaction.
   */
  public settle(
    promise: PromiseRow,
    nonce: string,
    wanted: Wanted,
    note: string | null,
    now: number,
  ): number[] {
    return this.wakes.ack(nonce, now, () =>
      this.move(promise.id, ["fired"], {
        state: wanted === "drop" ? "dropped" : "settled",
        now,
        reason:
          wanted === "drop" ? "dropped by its owner" : "settled by its owner",
        wanted,
        note,
      }),
    );
  }

  /**
   * Ended promises past `keepEndedMs` whose wakes are all acked, with their letters (the
   * promise row first, so the letter trigger lets it go). The caller holds the transaction.
   */
  public pruneEnded(now: number, keepEndedMs: number): number[] {
    const rows = this.database
      .prepare(
        `SELECT id, letter_id AS letterId FROM promises
          WHERE state NOT IN ('pending', 'fired') AND ended_at <= ?
            AND NOT EXISTS (SELECT 1 FROM wakes w WHERE w.schedule_id = promises.schedule_id
                              AND w.acked_at IS NULL)
            AND id NOT IN (SELECT continues FROM promises WHERE continues IS NOT NULL
                             AND state IN ('pending', 'fired'))`,
      )
      .all(now - keepEndedMs) as Array<{ id: number; letterId: number | null }>;
    for (const row of rows) {
      this.database.prepare("DELETE FROM promises WHERE id = ?").run(row.id);
      if (row.letterId !== null) {
        this.database
          .prepare("DELETE FROM letters WHERE id = ?")
          .run(row.letterId);
      }
    }
    return rows.map((row) => row.id);
  }
}
