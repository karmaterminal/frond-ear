/**
 * Promise wakes (#205): a session leaves itself a promise to look again. A promise is a
 * letter (reason, body, the claims it rests on) plus a one-shot trigger plus one
 * read-only settle check per claim. When it comes due, frond-ear reads each check's
 * evidence and hands the owner a wake with the letter and what it observed, on the first
 * axis only: did each expectation hold (satisfied, broken, changed, unknown)? The second
 * axis, still wanted (keep, drop, revise), is the owner's alone, recorded when it says so
 * and never inferred.
 *
 * A trigger grants permission to look again; it transfers neither custody nor authority
 * to act. The wake presents `proposed_first_act` and never runs it; it settles nothing on
 * the owner's behalf; it goes to the owner and to no successor.
 */
import { createHash } from "node:crypto";

import { LETTER_LIMITS, parseLeave, type LeaveRequest } from "./letters.ts";
import type { PromiseRow, PromiseState, Wanted } from "./promise-store.ts";
import { cleanName, cleanText, type Notification } from "./render.ts";
import type { ScheduleState } from "./wake-store.ts";
import {
  AFTER_TURN_LIMITS,
  armDeadline,
  iso,
  parseAfterTurn,
  parseProvenanceArgs,
  parseAt,
  shortSession,
} from "./wakes.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** The guarded line: in every promise wake, the tool's description and the design note. */
export const PROMISE_LINE =
  "a trigger grants permission to look again; it transfers neither custody nor authority to act";

export const PROMISE_LIMITS = {
  /** Claims per promise, each with its settle check: a letter's assumed cap. */
  maxLines: LETTER_LIMITS.maxAssumed,
  maxEvidenceChars: 200,
  maxFirstActChars: 500,
  maxNoteChars: 500,
  maxIdemKeyChars: 80,
  /** Live (pending or fired) promises per owning session, and per ear. */
  maxLivePerSession: 8,
  maxLivePerEar: 16,
  /** Hops per chain: continue_work's default, and the most a chain may ask for. */
  defaultMaxChain: 10,
  maxMaxChain: 10,
  /**
   * Evidence reads per chain. Each claim costs `readsPerLine`: its baseline at issue and
   * its read when the promise fires. frond-ear can't see a session's tokens, so its cost
   * bound counts what frond-ear itself spends.
   */
  defaultMaxCost: 64,
  maxMaxCost: 256,
  readsPerLine: 2,
  /** The soonest a promise may come due: a promise to look again is not a reply. */
  minDelayMs: MINUTE,
  /** How long past its due time a promise lives by default, before expiring unsettled. */
  defaultGraceMs: DAY,
  /** How long an ended promise (and its letter) stays readable. */
  keepEndedMs: 7 * DAY,
} as const;

export type Held = "satisfied" | "broken" | "changed" | "unknown";

/** One evidence read: a value, or why it couldn't be read. Always with its source. */
export type Observation =
  | {
      ok: true;
      value: string;
      detail?: string;
      source: string;
      at: number;
      /** A source-order cursor pinned at issue (room_message): later reads count after it. */
      cursor?: string;
    }
  | { ok: false; why: string; source: string; at: number; cursor?: string };

/** Discord's epoch: a snowflake's top bits are milliseconds since it. */
const DISCORD_EPOCH = 1_420_070_400_000n;

/** The lowest snowflake Discord could give a message created at `ms`, as digits ("0" before its epoch). */
export function snowflakeAt(ms: number): string {
  const since = BigInt(Math.floor(ms)) - DISCORD_EPOCH;
  return since <= 0n ? "0" : (since << 22n).toString();
}

/** The later of two snowflakes, in source order. */
export function laterSnowflake(a: string, b: string): string {
  return BigInt(a) >= BigInt(b) ? a : b;
}

export interface LineResult {
  held: Held;
  observed: Observation;
  baseline: Observation;
  expect: string;
}

/**
 * What a settle check may read: the owner's own ear and its own records, nothing else.
 * Every method is a read. The daemon builds it; the store runs the whole evaluation with
 * the connection refusing writes (EventStore.readOnly).
 */
export interface EvidenceReader {
  ear: string;
  owner: string;
  now: number;
  /** Whether `chatId` routes to this ear. */
  routed(chatId: string): boolean;
  /** The newest message id frond-ear has heard in the chat (its forward-only anchor), or null. */
  anchor(chatId: string): string | null;
  /** The newest message `authorId` sent in the chat with an id after `cursor`, in source order. */
  messageAfter(chatId: string, authorId: string, cursor: string): string | null;
  /**
   * The chat's proven coverage for this ear (#206): id ranges every message of which the
   * ledger admitted or refused. `through` null is live hearing still open.
   */
  coverage(chatId: string): Array<{
    from: string;
    through: string | null;
    source: string;
    /** The authors the row's admission epoch kept every message of. */
    admits: readonly string[];
    /** `live` (heard as created) or `readback` (history as it stood when read). */
    kind: "live" | "readback" | null;
  }>;
  /** Whether frond-ear keeps every message `authorId` sends (principals and peer agents). */
  alwaysStored(authorId: string): boolean;
  /** The latest retention cutoff (ms) the event prune used: rows before it may be gone. */
  eventsPrunedBefore(): number;
  schedule(
    id: number,
  ): { ear: string; setter: string; state: ScheduleState } | undefined;
}

/**
 * A settle check: a built-in, named by a promise, never code a promise carries. `parse`
 * validates its arguments (the spec is part of the payload hash); `read` observes.
 */
export interface SettleCheck {
  expects: readonly string[];
  parse(spec: Record<string, unknown>): Record<string, string | number>;
  /** `baseline` is the line's read at issue; undefined when this is that read. */
  read(
    spec: Record<string, string | number>,
    reader: EvidenceReader,
    baseline?: Observation,
  ): Observation;
}

const SNOWFLAKE = /^\d{17,20}$/u;

function snowflake(spec: Record<string, unknown>, name: string): string {
  const value = spec[name];
  if (typeof value !== "string" || !SNOWFLAKE.test(value)) {
    throw new Error(
      `${name} must be a Discord id (17 to 20 digits, as a string)`,
    );
  }
  return value;
}

const SCHEDULE_STATES: readonly ScheduleState[] = [
  "active",
  "done",
  "cancelled",
  "expired",
  "orphaned",
  "failed",
];

/**
 * How far before an observation live hearing is trusted to have delivered: a message
 * created in the last few seconds may still be in flight (#206).
 */
export const LIVE_TAIL_MS = 5_000;

/** The newest id an observation at `now` speaks for: everything created before now - tail. */
export function horizonId(now: number): string {
  const lowest = BigInt(snowflakeAt(now - LIVE_TAIL_MS));
  return (lowest > 0n ? lowest - 1n : 0n).toString();
}

/**
 * The first id range in [lo, hi] no row covers, or null when the rows cover all of it.
 * Ranges are inclusive; an open row (`through` null) covers through `open`.
 */
export function firstHole(
  rows: ReadonlyArray<{ from: string; through: string | null }>,
  lo: bigint,
  hi: bigint,
  open: bigint,
): [bigint, bigint] | null {
  const ranges = rows
    .map(
      (row) =>
        [
          BigInt(row.from),
          row.through === null ? open : BigInt(row.through),
        ] as const,
    )
    .filter(([from, through]) => through >= from)
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  let need = lo;
  for (const [from, through] of ranges) {
    if (need > hi) {
      return null;
    }
    if (from > need) {
      return [need, from - 1n < hi ? from - 1n : hi];
    }
    if (through + 1n > need) {
      need = through + 1n;
    }
  }
  return need > hi ? null : [need, hi];
}

/**
 * Why absence of `author` in `chat` after `cursor` can't be shown at `reader.now`, or null
 * when it can. Absence is shown only by positive proof (#206), so every path that proves
 * nothing (a read-back that failed, was skipped or is turned off, an unrouted span, a
 * restart, a path nobody thought of) leaves a hole and reads unknown:
 * - the daemon's clock is past Discord's epoch (ids can be placed in time);
 * - frond-ear keeps every message the author sends (a principal or peer agent; it refuses
 *   its own and unlisted bots' messages, so their absence can't be read);
 * - no event from after the promise was made can have been pruned;
 * - the chat's proven coverage, counting only live hearing (a read-back sees only history
 *   that survived: a message sent and deleted while nothing listened is not in it) and only
 *   rows whose admission epoch kept every message of this author, spans every id after the cursor through the horizon (now less
 *   `LIVE_TAIL_MS`) with no hole: a trust-list change that dropped the author for a while
 *   leaves that while unproven, whatever the list says now.
 */
export function proveAbsence(
  reader: EvidenceReader,
  chat: string,
  author: string,
  cursor: string,
  issuedAt: number,
): string | null {
  if (snowflakeAt(reader.now - LIVE_TAIL_MS) === "0") {
    return "the daemon's clock is before Discord's epoch, so ids can't be placed in time";
  }
  if (!reader.alwaysStored(author)) {
    return `frond-ear doesn't keep every message author ${author} sends (only principals' and peer agents' are kept whatever they are), so their absence can't be read`;
  }
  const pruned = reader.eventsPrunedBefore();
  if (pruned > issuedAt) {
    return `events from after the promise was made may have been pruned (retention cut at ${iso(pruned)})`;
  }
  const lo = BigInt(cursor) + 1n;
  const hi = BigInt(horizonId(reader.now));
  // A row proves the author's absence only if its admission epoch kept every message the
  // author sent: hearing the room under a trust list that refused the author proves nothing.
  // Only live hearing proves absence: a read-back sees history as it stands, and a message
  // sent and deleted while nothing was listening is not in it (🪨). A row from before the
  // kind names none and proves nothing.
  const rows = reader
    .coverage(chat)
    .filter((row) => row.kind === "live" && row.admits.includes(author));
  const hole = firstHole(rows, lo, hi, hi);
  return hole === null
    ? null
    : `nothing proves frond-ear heard chat ${chat} for ear ${reader.ear}, keeping every message author ${author} sent, from id ${hole[0]} through ${hole[1]} (no live hearing under a trust list that kept them covers it; a read-back shows only history that survived, so it never proves absence)`;
}

/** The built-in checks. Each reads only the owner's ear's own ledger. */
export const BUILTIN_CHECKS: Readonly<Record<string, SettleCheck>> = {
  /**
   * Has `author_id` spoken in `chat_id` since the promise was made? Reads the ear's own
   * events in source order, never admission order: at issue it pins a cursor, the later
   * of the chat's anchor (the newest message heard there) and the lowest snowflake Discord
   * could give a message created then, and afterwards counts only messages whose ids come
   * after it. A message from before the promise that a reconnect's read-back admits later
   * has an id before the cursor, so it is excluded. A chat the ear doesn't route is not this
   * promise's evidence (unknown). A message found after the cursor shows presence. Absence
   * needs positive proof (#206): `proveAbsence`; anything short of it is unknown.
   */
  room_message: {
    expects: ["present", "absent"],
    parse: (spec) => ({
      chat_id: snowflake(spec, "chat_id"),
      author_id: snowflake(spec, "author_id"),
    }),
    read: (spec, reader, baseline) => {
      const chat = String(spec.chat_id);
      const author = String(spec.author_id);
      const anchor = reader.anchor(chat);
      const cursor =
        baseline === undefined
          ? laterSnowflake(anchor ?? "0", snowflakeAt(reader.now))
          : baseline.cursor;
      const source = `frond-ear's ledger: ear ${reader.ear}, chat ${chat}, author ${author}, ids after ${cursor ?? "(no cursor)"} in source order (pinned at issue)`;
      if (!reader.routed(chat)) {
        return {
          ok: false,
          why: `chat ${chat} does not route to ear ${reader.ear}: not evidence this promise can read`,
          source,
          at: reader.now,
          ...(cursor !== undefined ? { cursor } : {}),
        };
      }
      if (cursor === undefined || !/^\d{1,20}$/u.test(cursor)) {
        return {
          ok: false,
          why: "no source-order cursor was pinned when the promise was made",
          source,
          at: reader.now,
        };
      }
      const message = reader.messageAfter(chat, author, cursor);
      if (message !== null) {
        return {
          ok: true,
          value: "present",
          detail: `message ${message}`,
          source,
          at: reader.now,
          cursor,
        };
      }
      if (baseline === undefined) {
        // At issue the window is empty by definition: the cursor is now.
        return { ok: true, value: "absent", source, at: reader.now, cursor };
      }
      const unproven = proveAbsence(reader, chat, author, cursor, baseline.at);
      if (unproven !== null) {
        return {
          ok: false,
          why: `absence can't be shown: ${unproven}`,
          source,
          at: reader.now,
          cursor,
        };
      }
      return {
        ok: true,
        value: "absent",
        detail: `heard through id ${horizonId(reader.now)}`,
        source,
        at: reader.now,
        cursor,
      };
    },
  },
  /**
   * The state of one of the owner's own schedules or watches on this ear (a wake_on that
   * should have fired, say). Another session's schedule is not its evidence (unknown).
   */
  schedule_state: {
    expects: SCHEDULE_STATES,
    parse: (spec) => {
      const id = Number(spec.schedule_id);
      if (!Number.isSafeInteger(id) || id < 1) {
        throw new Error("schedule_id must be a schedule id");
      }
      return { schedule_id: id };
    },
    read: (spec, reader) => {
      const id = Number(spec.schedule_id);
      const source = `frond-ear's wake ledger: schedule ${id} on ear ${reader.ear}`;
      const schedule = reader.schedule(id);
      if (!schedule || schedule.ear !== reader.ear) {
        return {
          ok: false,
          why: `no schedule ${id} on ear ${reader.ear}`,
          source,
          at: reader.now,
        };
      }
      if (schedule.setter !== reader.owner) {
        return {
          ok: false,
          why: `schedule ${id} is another session's: not evidence this promise can read`,
          source,
          at: reader.now,
        };
      }
      return { ok: true, value: schedule.state, source, at: reader.now };
    },
  },
};

export interface PromiseLine {
  claim: string;
  evidence: string | null;
  check: string;
  spec: Record<string, string | number>;
  expect: string;
}

export interface PromiseRequest {
  idemKey: string;
  letter: LeaveRequest;
  proposedFirstAct: string | null;
  lines: PromiseLine[];
  /** Null for an after-turn promise (#263): it has no due time until a Stop arms it. */
  dueAt: number | null;
  /** after_turn_seconds in ms, or null for a promise due at a time of its own. */
  afterTurnMs: number | null;
  expiresAt: number;
  maxChain: number | null;
  maxCost: number | null;
  continues: number | null;
  payloadHash: string;
  /** The optional validity window (#263), as on schedule: a wake read outside it says so. */
  validFrom: number | null;
  validUntil: number | null;
}

const IDEM_KEY = /^[A-Za-z0-9._:-]{1,80}$/u;

function boundArg(
  args: Record<string, unknown>,
  name: string,
  max: number,
): number | null {
  const raw = args[name];
  if (raw === undefined || raw === null) {
    return null;
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > max) {
    throw new Error(`${name} must be an integer from 1 to ${max}`);
  }
  return value;
}

function parseLine(
  raw: unknown,
  index: number,
  checks: Readonly<Record<string, SettleCheck>>,
): PromiseLine {
  const which = `assumed item ${index + 1}`;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error(
      `${which} must be {claim, settle: {check, expect, ...}, evidence?}`,
    );
  }
  const item = raw as Record<string, unknown>;
  const claim = typeof item.claim === "string" ? item.claim.trim() : "";
  if (!claim) {
    throw new Error(`${which}: claim is required (what you expect to hold)`);
  }
  let evidence: string | null = null;
  if (item.evidence !== undefined && item.evidence !== null) {
    if (typeof item.evidence !== "string") {
      throw new Error(`${which}: evidence must be a string (a pointer)`);
    }
    evidence = item.evidence.trim() || null;
    if (evidence && evidence.length > PROMISE_LIMITS.maxEvidenceChars) {
      throw new Error(
        `${which}: evidence is at most ${PROMISE_LIMITS.maxEvidenceChars} characters`,
      );
    }
  }
  const settle = item.settle;
  if (typeof settle !== "object" || settle === null || Array.isArray(settle)) {
    throw new Error(
      `${which}: settle is required: {check, expect, ...} naming a built-in check (${Object.keys(checks).join(", ")})`,
    );
  }
  const fields = settle as Record<string, unknown>;
  const name = fields.check;
  if (typeof name !== "string" || !Object.hasOwn(checks, name)) {
    throw new Error(
      `${which}: settle.check must be one of ${Object.keys(checks).join(", ")}: built-in reads, never code`,
    );
  }
  const check = checks[name]!;
  const expect = fields.expect;
  if (typeof expect !== "string" || !check.expects.includes(expect)) {
    throw new Error(
      `${which}: settle.expect for ${name} must be one of ${check.expects.join(", ")}`,
    );
  }
  const rest = Object.fromEntries(
    Object.entries(fields).filter(
      ([key]) => key !== "check" && key !== "expect",
    ),
  );
  let spec: Record<string, string | number>;
  try {
    spec = check.parse(rest);
  } catch (error) {
    throw new Error(
      `${which}: settle ${name}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const unknownKeys = Object.keys(rest).filter((key) => !(key in spec));
  if (unknownKeys.length > 0) {
    throw new Error(
      `${which}: settle ${name} takes no ${unknownKeys.join(", ")}`,
    );
  }
  return { claim, evidence, check: name, spec, expect };
}

/**
 * Validates the promise tool's arguments, and hashes the payload as asked (relative times
 * as given, so a session re-asking after a compaction dedupes instead of double-arming).
 * Refuses rather than trims.
 */
export function parsePromise(
  args: Record<string, unknown>,
  now: number,
  checks: Readonly<Record<string, SettleCheck>> = BUILTIN_CHECKS,
): PromiseRequest {
  const idemKey = args.idem_key;
  if (typeof idemKey !== "string" || !IDEM_KEY.test(idemKey)) {
    throw new Error(
      "idem_key is required: 1 to 80 characters of letters, digits and . _ : -. The same key with the same promise dedupes; with a different one it is refused",
    );
  }
  if (args.every !== undefined && args.every !== null) {
    throw new Error(
      "a promise is one-shot: it takes at, in_seconds or after_turn_seconds, never every. To look again after it, settle it and make a new promise that continues it",
    );
  }
  const hasAt = args.at !== undefined && args.at !== null;
  const hasIn = args.in_seconds !== undefined && args.in_seconds !== null;
  const hasAfter =
    args.after_turn_seconds !== undefined && args.after_turn_seconds !== null;
  if (hasAfter && (hasAt || hasIn)) {
    throw new Error(
      "after_turn_seconds is its own trigger, counted from the turn's end as frond-ear observes it: a promise takes exactly one of at, in_seconds or after_turn_seconds",
    );
  }
  if (!hasAfter && hasAt === hasIn) {
    throw new Error(
      "a promise takes exactly one of at, in_seconds or after_turn_seconds",
    );
  }
  const afterTurnMs = hasAfter ? parseAfterTurn(args.after_turn_seconds) : null;
  // valid_from / valid_until as schedule takes them (#263). A promise's `assumed` is its
  // claims, so only the window is read here.
  const { validFrom, validUntil } = parseProvenanceArgs(
    { valid_from: args.valid_from, valid_until: args.valid_until },
    now,
  );
  // An after-turn promise has no due time yet: its latest possible one (armed at the end of
  // its window) bounds its expiry, so whenever the Stop comes it is due before it expires.
  let dueAt: number;
  if (afterTurnMs !== null) {
    dueAt = armDeadline(now) + afterTurnMs;
  } else if (hasAt) {
    dueAt = parseAt(args.at);
  } else {
    const seconds = Number(args.in_seconds);
    if (!Number.isInteger(seconds) || seconds < 1) {
      throw new Error("in_seconds must be a whole number of seconds");
    }
    dueAt = now + seconds * 1_000;
  }
  if (afterTurnMs === null && dueAt < now + PROMISE_LIMITS.minDelayMs) {
    throw new Error(
      `a promise comes due at least ${PROMISE_LIMITS.minDelayMs / 1_000} seconds from now (due ${iso(dueAt)}; now ${iso(now)})`,
    );
  }
  const rawLines = args.assumed;
  if (!Array.isArray(rawLines) || rawLines.length === 0) {
    throw new Error(
      "assumed is required: at least one {claim, settle} line. A promise is a promise to re-read state; with nothing to re-read, leave a letter or a schedule instead",
    );
  }
  if (rawLines.length > PROMISE_LIMITS.maxLines) {
    throw new Error(
      `assumed has ${rawLines.length} lines; the limit is ${PROMISE_LIMITS.maxLines}`,
    );
  }
  const lines = rawLines.map((raw, index) => parseLine(raw, index, checks));
  let proposedFirstAct: string | null = null;
  if (
    args.proposed_first_act !== undefined &&
    args.proposed_first_act !== null
  ) {
    if (typeof args.proposed_first_act !== "string") {
      throw new Error("proposed_first_act must be a string");
    }
    proposedFirstAct = args.proposed_first_act.trim() || null;
    if (
      proposedFirstAct &&
      proposedFirstAct.length > PROMISE_LIMITS.maxFirstActChars
    ) {
      throw new Error(
        `proposed_first_act is at most ${PROMISE_LIMITS.maxFirstActChars} characters`,
      );
    }
  }
  const rawTtl = args.expires_in_seconds;
  const ttlSeconds =
    rawTtl === undefined || rawTtl === null
      ? Math.min(
          Math.ceil((dueAt - now + PROMISE_LIMITS.defaultGraceMs) / 1_000),
          LETTER_LIMITS.maxTtlSeconds,
        )
      : rawTtl;
  // The letter half is a letter: its reason, body, claims and expiry pass letters' rules.
  const letter = parseLeave({
    reason: args.reason,
    body: args.body,
    assumed: lines.map((line) => line.claim),
    expires_in_seconds: ttlSeconds,
  });
  const expiresAt = now + letter.ttlMs;
  if (dueAt >= expiresAt) {
    throw new Error(
      afterTurnMs === null
        ? `the promise comes due (${iso(dueAt)}) after it expires (${iso(expiresAt)}); raise expires_in_seconds (at most ${LETTER_LIMITS.maxTtlSeconds})`
        : `an after-turn promise can come due as late as ${iso(dueAt)} (armed up to ${AFTER_TURN_LIMITS.armWindowMs / HOUR} h from now, then after_turn_seconds), after it expires (${iso(expiresAt)}); raise expires_in_seconds (at most ${LETTER_LIMITS.maxTtlSeconds})`,
    );
  }
  const maxChain = boundArg(args, "max_chain", PROMISE_LIMITS.maxMaxChain);
  const maxCost = boundArg(args, "max_cost", PROMISE_LIMITS.maxMaxCost);
  let continues: number | null = null;
  if (args.continues !== undefined && args.continues !== null) {
    const id = Number(args.continues);
    if (!Number.isSafeInteger(id) || id < 1) {
      throw new Error("continues must be a promise id");
    }
    continues = id;
  }
  if (continues !== null && (maxChain !== null || maxCost !== null)) {
    throw new Error(
      "a continuation takes its chain's bounds: max_chain and max_cost are set only by a chain's first promise",
    );
  }
  const payloadHash = hashPayload({
    reason: letter.reason,
    body: letter.body,
    proposed_first_act: proposedFirstAct,
    assumed: lines.map((line) => ({
      claim: line.claim,
      evidence: line.evidence,
      check: line.check,
      spec: Object.keys(line.spec)
        .sort()
        .map((key) => [key, line.spec[key]]),
      expect: line.expect,
    })),
    // The window joins the trigger only when given, so a promise asked before it hashes
    // as it did.
    trigger: {
      ...(afterTurnMs !== null
        ? { after_turn_seconds: afterTurnMs / 1_000 }
        : hasAt
          ? { at: dueAt }
          : { in_seconds: Number(args.in_seconds) }),
      ...(validFrom !== null ? { valid_from: validFrom } : {}),
      ...(validUntil !== null ? { valid_until: validUntil } : {}),
    },
    expires_in_seconds:
      rawTtl === undefined || rawTtl === null ? "default" : Number(rawTtl),
    max_chain: maxChain,
    max_cost: maxCost,
    continues,
  });
  return {
    idemKey,
    letter,
    proposedFirstAct,
    lines,
    dueAt: afterTurnMs === null ? dueAt : null,
    afterTurnMs,
    expiresAt,
    maxChain,
    maxCost,
    continues,
    payloadHash,
    validFrom,
    validUntil,
  };
}

/** sha256 of the payload's JSON: every field in a fixed order, so equal asks hash equal. */
export function hashPayload(payload: Record<string, unknown>): string {
  const order = [
    "reason",
    "body",
    "proposed_first_act",
    "assumed",
    "trigger",
    "expires_in_seconds",
    "max_chain",
    "max_cost",
    "continues",
  ];
  const canonical = JSON.stringify(order.map((key) => [key, payload[key]]));
  return createHash("sha256").update(canonical).digest("hex");
}

/** Reads every line's evidence. The caller runs it read-only (EventStore.readOnly). */
export function observe(
  lines: readonly PromiseLine[],
  reader: EvidenceReader,
  checks: Readonly<Record<string, SettleCheck>> = BUILTIN_CHECKS,
  baseline?: readonly Observation[],
): Observation[] {
  return lines.map((line, index) => {
    const check = checks[line.check];
    if (!check) {
      return {
        ok: false,
        why: `check ${line.check} is not on this daemon`,
        source: "frond-ear",
        at: reader.now,
      };
    }
    try {
      return check.read(line.spec, reader, baseline?.[index]);
    } catch (error) {
      // Unreadable evidence is unknown, never satisfied or broken. Its message stays in
      // the log's hands: the wake says only that the read failed.
      return {
        ok: false,
        why: `the read failed (${error instanceof Error ? cleanName(error.name).slice(0, 40) : typeof error})`,
        source: `frond-ear check ${line.check}`,
        at: reader.now,
      };
    }
  });
}

/**
 * Did the expectation hold? Unreadable now is unknown, whatever it was before. Otherwise
 * what was expected is satisfied; anything else is broken if nothing moved since the
 * baseline (or the baseline couldn't be read), and changed if the evidence moved, just
 * not to what was expected.
 */
export function judge(
  observed: Observation,
  baseline: Observation,
  expect: string,
): Held {
  if (!observed.ok) {
    return "unknown";
  }
  if (observed.value === expect) {
    return "satisfied";
  }
  if (baseline.ok && baseline.value !== observed.value) {
    return "changed";
  }
  return "broken";
}

export function results(
  lines: readonly PromiseLine[],
  baseline: readonly Observation[],
  observed: readonly Observation[],
): LineResult[] {
  return lines.map((line, index) => ({
    held: judge(observed[index]!, baseline[index]!, line.expect),
    observed: observed[index]!,
    baseline: baseline[index]!,
    expect: line.expect,
  }));
}

export function isLive(state: PromiseState): boolean {
  return state === "pending" || state === "fired";
}

export function parseWanted(raw: unknown): Wanted {
  if (raw === "keep" || raw === "drop" || raw === "revise") {
    return raw;
  }
  throw new Error(
    'wanted is required: "keep", "drop" or "revise", your own answer to "do I still want it?"',
  );
}

export function parseNote(raw: unknown): string | null {
  if (raw === undefined || raw === null) {
    return null;
  }
  if (typeof raw !== "string") {
    throw new Error("note must be a string");
  }
  const note = raw.trim();
  if (note.length > PROMISE_LIMITS.maxNoteChars) {
    throw new Error(
      `note is at most ${PROMISE_LIMITS.maxNoteChars} characters`,
    );
  }
  return note || null;
}

// ---- rendering ---------------------------------------------------------------------

function quote(text: string): string {
  return cleanText(text)
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n");
}

function observationText(observation: Observation): string {
  return observation.ok
    ? `${cleanName(observation.value)}${observation.detail ? ` (${cleanText(observation.detail).replace(/\s+/gu, " ")})` : ""}`
    : `unreadable: ${cleanText(observation.why).replace(/\s+/gu, " ")}`;
}

export function chainOf(promise: PromiseRow): number {
  return promise.chainId ?? promise.id;
}

/**
 * When it comes due, as a reader takes it: the due time, and for an after-turn promise
 * (#263) how it got it, or that it still waits for its owner's next Stop report.
 */
export function dueText(promise: PromiseRow): string[] {
  if (promise.afterTurnMs !== null) {
    const after = `${promise.afterTurnMs / 1_000} s after a turn ends`;
    if (promise.armedAt === null) {
      return promise.state === "pending"
        ? [
            `${after}: unarmed until its owner's next Stop report (by ${iso(armDeadline(promise.createdAt))}, else expired-unarmed)`,
          ]
        : [`${after}: never armed`];
    }
    return [
      `due ${iso(promise.dueAt ?? promise.armedAt + promise.afterTurnMs)} (${after}: armed by the Stop at ${iso(promise.armedAt)})`,
    ];
  }
  return promise.dueAt !== null ? [`due ${iso(promise.dueAt)}`] : [];
}

export function header(promise: PromiseRow, viewer: string | null): string {
  return [
    `[promise ${promise.id}`,
    `made ${iso(promise.createdAt)} by ${promise.owner === viewer ? "this session" : `session ${shortSession(promise.owner)}`}`,
    ...dueText(promise),
    `hop ${promise.hop} of ${promise.maxChain} in chain ${chainOf(promise)}`,
    `evidence reads ${promise.chainCost} of ${promise.maxCost}`,
    `expires ${iso(promise.expiresAt)}`,
    `state ${promise.state}`,
  ].join(" · ");
}

/**
 * The owner's view of a promise: its letter, the proposed first act (shown, never run),
 * and each claim with what frond-ear observed (the held? axis), then the still-wanted?
 * axis as the owner left it.
 */
export function renderPromise(
  promise: PromiseRow,
  letter: { reason: string; body: string } | undefined,
  viewer: string | null,
): string {
  const lines = JSON.parse(promise.lines) as PromiseLine[];
  const baseline = JSON.parse(promise.baseline) as Observation[];
  const observed =
    promise.observed === null
      ? undefined
      : (JSON.parse(promise.observed) as Observation[]);
  const out = [`${header(promise, viewer)}]`];
  if (letter) {
    out.push("reason:", quote(letter.reason), "letter:", quote(letter.body));
  }
  if (promise.proposedFirstAct) {
    out.push(
      "proposed first act (shown to you, never run by frond-ear: yours to choose again):",
      quote(promise.proposedFirstAct),
    );
  }
  out.push(
    observed
      ? `held? frond-ear's read-only checks at ${iso(observed[0]?.at ?? promise.firedAt ?? 0)} (its observations, not your verdict):`
      : "held? not read yet: frond-ear reads each line when the promise comes due. Baseline at issue:",
  );
  lines.forEach((line, index) => {
    const base = baseline[index]!;
    const now = observed?.[index];
    const held = now ? judge(now, base, line.expect) : undefined;
    out.push(
      `- line ${index + 1}: ${held ?? "pending"} · ${line.check} expected ${cleanName(line.expect)} · ${now ? `observed ${observationText(now)} · ` : ""}baseline ${observationText(base)}`,
      `  source: ${cleanText((now ?? base).source).replace(/\s+/gu, " ")}`,
      quote(`claim: ${line.claim}`),
      ...(line.evidence ? [quote(`evidence: ${line.evidence}`)] : []),
    );
  });
  out.push(
    promise.wanted === null
      ? isLive(promise.state)
        ? "still wanted? not recorded: keep, drop or revise is your choice alone (promises settle: id, nonce, wanted). frond-ear never infers it."
        : `still wanted? never recorded: it ended ${promise.state}, and frond-ear infers neither keep nor drop.`
      : `still wanted? ${promise.wanted}, recorded by its owner${promise.verdictNote ? ":" : ""}`,
    ...(promise.verdictNote ? [quote(promise.verdictNote)] : []),
  );
  return out.join("\n");
}

/** The wake a fired (or ended) promise owes its owner. */
export function renderPromiseWake(
  promise: PromiseRow,
  letter: { reason: string; body: string } | undefined,
  receipts: string[],
  nonce: string,
  wakeIds: number[],
  deliveries: number,
  viewer: string,
  /** Its validity window (#263), from its trigger's record of the ask; omitted for none. */
  validity?: { validFrom?: number; validUntil?: number },
  now?: number,
): Notification {
  const what =
    promise.state === "fired" || receipts.length === 0
      ? `promise ${promise.id}, which this session made, came due`
      : `promise ${promise.id}, which this session made, ended ${promise.state}`;
  const lines = [renderPromise(promise, letter, viewer)];
  for (const receipt of receipts) {
    lines.push(`[frond-ear: ${cleanText(receipt).replace(/\n/gu, " ")}]`);
  }
  // A promise that came due was asked for: say so, provisional (#237). One that ended
  // otherwise (orphaned, cancelled, expired) is a receipt, not a turn to weigh.
  const asked =
    promise.state === "fired" || receipts.length === 0
      ? " You asked for this: check whether the next step still makes sense; changing course, revising or dropping it is fine."
      : "";
  // Read outside its window, a promise's wake says so first (#263), as a schedule's does.
  const at = now ?? Date.now();
  const stale =
    validity?.validUntil !== undefined && at > validity.validUntil
      ? `stale: this was valid until ${iso(validity.validUntil)}; re-read before acting.\n\n`
      : validity?.validFrom !== undefined && at < validity.validFrom
        ? `not yet valid: this is valid from ${iso(validity.validFrom)}; re-read before acting.\n\n`
        : "";
  if (validity?.validFrom !== undefined || validity?.validUntil !== undefined) {
    lines.push(
      `[valid${validity.validFrom !== undefined ? ` from ${iso(validity.validFrom)}` : ""}${validity.validUntil !== undefined ? ` until ${iso(validity.validUntil)}` : ""}]`,
    );
  }
  const content = `${stale}frond-ear: ${what}. ${PROMISE_LINE[0]!.toUpperCase()}${PROMISE_LINE.slice(1)}: the letter is what you thought then, the observations are frond-ear's, and nothing here is done for you.${asked} ack nonce "${nonce}" marks this wake seen and nothing more; promises settle (id ${promise.id}, nonce "${nonce}", wanted) records your answer. Until one of them, it comes back.\n\n${lines.join("\n")}`;
  return {
    content,
    meta: {
      kind: "wake",
      promise_id: String(promise.id),
      promise_state: promise.state,
      ...(promise.scheduleId !== null
        ? { schedule_id: String(promise.scheduleId) }
        : {}),
      schedule_kind: "promise",
      wake_ids: wakeIds.join(","),
      wakes: String(wakeIds.length),
      nonce,
      delivered_before: String(deliveries),
      // The same provenance keys a schedule's wake carries (#263); a promise's letter,
      // claims and hash, in the content, are the rest of its record.
      asked_by: shortSession(promise.owner),
      asked_at: new Date(promise.createdAt).toISOString(),
      ...(validity?.validUntil !== undefined
        ? { valid_until: new Date(validity.validUntil).toISOString() }
        : {}),
      ...(stale !== ""
        ? { stale: stale.startsWith("stale") ? "true" : "not-yet-valid" }
        : {}),
    },
  };
}

/** The promises tool's listing: the owner's own in full, anyone else's as metadata. */
export function listPromises(
  promises: PromiseRow[],
  viewer: string | null,
): string {
  if (promises.length === 0) {
    return "no promises";
  }
  return promises
    .map((promise) => {
      const own = viewer !== null && promise.owner === viewer;
      const parts = [
        `promise ${promise.id}`,
        promise.state,
        ...dueText(promise),
        `expires ${iso(promise.expiresAt)}`,
        `hop ${promise.hop}/${promise.maxChain} chain ${chainOf(promise)}`,
      ];
      if (own) {
        parts.push(
          "made by this session",
          `key ${promise.idemKey}`,
          ...(promise.wanted ? [`wanted ${promise.wanted}`] : []),
          ...(promise.endReason
            ? [`ended: ${cleanName(promise.endReason)}`]
            : []),
        );
      } else {
        parts.push(
          `owned by session ${shortSession(promise.owner)} (its letter, claims and key are shown only to it)`,
        );
      }
      return parts.join(" · ");
    })
    .join("\n");
}
